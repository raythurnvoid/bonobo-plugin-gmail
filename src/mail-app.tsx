import type { BonoboClient } from "bonobo-plugin-sdk/frontend";
import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { gmail_ApiError, gmail_new_request_id, gmail_page_post, gmail_status_response } from "./gmail-api";
import { register_mail_tools, type MailAccount, type MailView } from "./mail-agent-tools";
import {
	create_draft,
	delete_draft,
	get_draft,
	list_drafts,
	new_draft_id,
	update_draft,
	type DraftFields,
	type DraftRow,
	type DraftText,
} from "./mail-drafts";
import { create_mailbox_walk, read_email, type Email, type EmailRow, type MailboxWalk } from "./mail-emails";
import { get_error_message } from "./mail-retry";
import { send_draft } from "./mail-send";
import "./mail.css";

/**
 * Rows shown per "Show more". Each shown row reads its file once.
 */
const PAGE_SIZE = 30;

/**
 * The SDK README asks for about 4 calls in flight per route.
 */
const ROW_READ_CONCURRENCY = 4;

/**
 * How much of an email a reply quotes. Even with 3-byte characters this stays far under the 50 KB
 * draft limit.
 */
const MAX_QUOTED_CHARS = 3000;

/**
 * Save typed text this long after the member stops typing. Each save makes a new message in Gmail,
 * so do not save on every short pause. Leaving a field saves at once.
 */
const AUTOSAVE_DELAY_MS = 10_000;

/**
 * Read the sync status this often while the page is visible. A sync runs at most once a minute.
 * The email list is read again only when the sync saved a newer email.
 */
const NEW_MAIL_POLL_MS = 60_000;

/**
 * Read the drafts again this often while the last read failed or a draft is still being saved.
 * Otherwise the drafts have no timer.
 */
const DRAFTS_RETRY_MS = 5000;

type Selection = { kind: "email"; path: string } | { kind: "draft"; id: string } | null;

type ReplyDraft = { fields: DraftFields; replyToGmailMessageId: string | null };

function format_date(iso: string) {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) {
		return "";
	}
	return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function sender_name(from: string) {
	const match = /^\s*"?([^"<]+?)"?\s*<[^>]+>\s*$/u.exec(from);
	return match ? match[1] : from;
}

function addresses_text(addresses: string[]) {
	return addresses.join(", ");
}

function parse_addresses(text: string) {
	return text
		.split(/[,;\n]/u)
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
}

/**
 * The address part only. A display name such as `"ceo@company.com" <someone@else.io>` cannot hide
 * where the email really goes.
 */
function bare_address(recipient: string) {
	return /<([^<>]+)>\s*$/u.exec(recipient)?.[1] ?? recipient;
}

function reply_draft(email: Email): ReplyDraft {
	const subject = /^re:/iu.test(email.headers.subject) ? email.headers.subject : `Re: ${email.headers.subject}`;
	// Quote only the start of a long email.
	const quotedText = email.body.length > MAX_QUOTED_CHARS ? `${email.body.slice(0, MAX_QUOTED_CHARS)}…` : email.body;
	const quoted = quotedText
		.split("\n")
		.map((line) => `> ${line}`)
		.join("\n");
	return {
		fields: {
			to: email.headers.direction === "sent" ? email.headers.to : [email.headers.from],
			cc: [],
			subject,
			body: `\n\nOn ${format_date(email.headers.date)}, ${email.headers.from} wrote:\n${quoted}`,
		},
		replyToGmailMessageId: email.headers.gmailMessageId,
	};
}

/**
 * Why this member cannot write drafts for the account, or null when they can.
 */
function compose_block(account: MailAccount) {
	if (!account.isComposer) {
		return `Only the member who connected ${account.emailAddress} can write drafts for it.`;
	}
	if (!account.canCompose) {
		return `Drafts are off for ${account.emailAddress}. Open the Gmail page and press Allow drafts and Send.`;
	}
	return null;
}

/**
 * Read every connected account from the status route. It pages 25 accounts at a time.
 *
 * It also renews the sync's Press grant when Press stopped accepting it. A plugin update does that:
 * Press ties each grant to the installed version, and only an open plugin page can get a new one.
 * The Gmail page does the same, so sync keeps running for a member who only opens Mail. The sync
 * notices a refused grant only at its next Press write, which can be minutes after the page loaded,
 * so the new-mail check calls this too. Like the Gmail page, renew once each time an account connection
 * needs repair while the page is open (`repaired`).
 *
 * `newestEmailAt` maps each account id to the Gmail time of its newest saved email, or 0 before the
 * first one. Backfill saves older mail, so only newer mail makes it grow.
 */
async function list_accounts(client: Pick<BonoboClient, "apiOrigin" | "getToken" | "refreshToken">, repaired: Set<string>) {
	const accounts: MailAccount[] = [];
	const newestEmailAt = new Map<string, number>();
	let cursor: string | null = null;
	do {
		const page: z.infer<typeof gmail_status_response> = await gmail_page_post(client, "/page/status", { cursor }, gmail_status_response);
		for (const account of page.accounts) {
			const repairKey = `${account.accountId}:${account.connectionGeneration}`;
			// Repair keeps the generation. Forget the key once the grant works again, so a later refusal
			// (for example after the next plugin update) is repaired too.
			if (!account.canRepair) repaired.delete(repairKey);
			if (account.canRepair && !repaired.has(repairKey)) {
				repaired.add(repairKey);
				gmail_page_post(
					client,
					"/page/press-repair",
					{ accountId: account.accountId, expectedGeneration: account.connectionGeneration, clientRequestId: gmail_new_request_id() },
					z.object({}),
				).catch((error: unknown) => {
					console.error("[MailApp.list_accounts] Failed to renew the Bonobo Senate grant", { error, accountId: account.accountId });
				});
			}
			if (account.syncStatus !== "disconnected") {
				accounts.push({
					accountId: account.accountId,
					emailAddress: account.emailAddress,
					destinationPath: account.destinationPath,
					canCompose: account.canCompose,
					isComposer: account.isComposer,
				});
				newestEmailAt.set(account.accountId, account.newestEmailAt ?? 0);
			}
		}
		cursor = page.cursor;
	} while (cursor !== null);
	return { accounts, newestEmailAt };
}

export function MailApp(props: { client: BonoboClient }) {
	const { client } = props;

	const [accounts, setAccounts] = useState<MailAccount[] | null>(null);
	const [accountId, setAccountId] = useState<string | null>(null);
	const [folder, setFolder] = useState<MailView["folder"]>("all");
	const [rows, setRows] = useState<EmailRow[]>([]);
	const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
	const [walkDone, setWalkDone] = useState(false);
	const [loading, setLoading] = useState(false);
	const [listError, setListError] = useState<string | null>(null);
	// Folders the member cannot open. The walk skips them.
	const [lockedFolders, setLockedFolders] = useState<string[]>([]);
	const [selection, setSelection] = useState<Selection>(null);
	const [openEmail, setOpenEmail] = useState<Email | null>(null);
	const [readerError, setReaderError] = useState<string | null>(null);
	const [drafts, setDrafts] = useState<DraftRow[] | null>(null);
	const [moreDrafts, setMoreDrafts] = useState(false);
	const [draftsError, setDraftsError] = useState<string | null>(null);
	// The open draft while it has typed text that is not saved yet. The agent tools must not write over it.
	const [unsavedDraftId, setUnsavedDraftId] = useState<string | null>(null);
	const [composeError, setComposeError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	const account = accounts?.find((candidate) => candidate.accountId === accountId) ?? null;
	const composeBlock = account ? compose_block(account) : null;
	const draftsPending = draftsError !== null || (drafts?.some((draft) => draft.saving) ?? false);

	const walk = useMemo(
		() => (account === null ? null : create_mailbox_walk(client, account.destinationPath)),
		[client, account?.destinationPath],
	);
	// The walk that owns the list. A result from an older walk is dropped.
	const walkRef = useRef<MailboxWalk | null>(null);
	// The walk keeps one read position, so only one fill may run at a time.
	const fillingRef = useRef(false);
	// Row reads: paths waiting, paths already queued, and how many reads run now.
	const rowReadQueueRef = useRef<string[]>([]);
	const rowReadQueuedRef = useRef(new Set<string>());
	const rowReadsActiveRef = useRef(0);
	// The email the member asked for last. A slower read of an older click is dropped.
	const requestedEmailRef = useRef<string | null>(null);
	// Account connections whose Press grant this page renewed and that still need repair.
	const repairedRef = useRef(new Set<string>());

	// The agent tools run outside React. Give them the latest view on every call.
	const viewRef = useRef<MailView>({ account, folder, rows, openEmail, openDraftId: null, unsavedDraftId: null, drafts: [] });
	viewRef.current = {
		account,
		folder,
		rows,
		openEmail: selection?.kind === "email" ? openEmail : null,
		openDraftId: selection?.kind === "draft" ? selection.id : null,
		unsavedDraftId,
		drafts: drafts ?? [],
	};

	/**
	 * Read the draft list now. The agent tools call this too, so read the account from the latest
	 * view, and drop the answer when the member switched account meanwhile.
	 */
	const reload_drafts = async () => {
		const current = viewRef.current.account;
		if (current === null || compose_block(current) !== null) {
			return;
		}

		const page = await list_drafts(client, current.accountId, null);
		if (viewRef.current.account?.accountId === current.accountId) {
			setDraftsError(null);
			setDrafts(page.drafts);
			setMoreDrafts(page.cursor !== null);
		}
	};

	// A failed read keeps the old list and shows the error. The retry timer below reads again.
	const refresh_drafts = () => {
		reload_drafts().catch((listError: unknown) => setDraftsError(get_error_message(listError)));
	};

	const show_email = (email: Email) => {
		requestedEmailRef.current = email.path;
		setFolder("all");
		setSelection({ kind: "email", path: email.path });
		setOpenEmail(email);
		setReaderError(null);
	};

	const open_email = (path: string) => {
		requestedEmailRef.current = path;
		setSelection({ kind: "email", path });
		setOpenEmail(null);
		setReaderError(null);
		if (rows.some((row) => row.path === path && row.locked)) {
			setReaderError(`You cannot open ${path}. It is locked in Files. Ask a member who can manage it to give you access.`);
			return;
		}
		read_email(client, path).then(
			(email) => {
				if (requestedEmailRef.current === path) {
					setOpenEmail(email);
				}
			},
			(readError: unknown) => {
				if (requestedEmailRef.current === path) {
					setReaderError(get_error_message(readError));
				}
			},
		);
	};

	const open_draft = (id: string) => {
		requestedEmailRef.current = null;
		setFolder("drafts");
		setSelection({ kind: "draft", id });
		setNotice(null);
	};

	// Save a new draft in Gmail at once, so the editor always edits a saved draft.
	const start_draft = (draft: ReplyDraft) => {
		if (account === null) {
			return;
		}

		const id = new_draft_id();
		setComposeError(null);
		// Open the draft only after the list has it, so the reader never says it is missing.
		create_draft(client, { accountId: account.accountId, clientDraftId: id, ...draft, byAgent: false })
			.then(() => reload_drafts().catch(() => {}))
			.then(
				() => open_draft(id),
				(saveError: unknown) => setComposeError(get_error_message(saveError)),
			);
	};

	/**
	 * Read older folders until the list holds `target` rows or the account has no more mail.
	 */
	const fill_rows = (fromWalk: MailboxWalk, listed: number, target: number) => {
		if (fillingRef.current) {
			return;
		}
		fillingRef.current = true;
		setLoading(true);
		setListError(null);

		const step = async () => {
			let count = listed;
			while (count < target) {
				const next = await fromWalk.next();
				// The member switched accounts. Drop what this walk found.
				if (walkRef.current !== fromWalk) {
					return;
				}
				setLockedFolders([...fromWalk.lockedFolders]);
				if (next === null) {
					setWalkDone(true);
					return;
				}
				count += next.length;
				// Append, so row reads that finished meanwhile are kept. Skip rows the list already has: new
				// mail shown at the top can come again when a month read starts over after a Move or Rename.
				setRows((current) => {
					const known = new Set(current.map((row) => row.path));
					return [...current, ...next.filter((row) => !known.has(row.path))];
				});
			}
		};
		step()
			.catch((walkError: unknown) => {
				if (walkRef.current === fromWalk) {
					setListError(get_error_message(walkError));
				}
			})
			.finally(() => {
				fillingRef.current = false;
				if (walkRef.current === fromWalk) {
					setLoading(false);
				}
			});
	};

	const load_more = () => {
		if (walk === null || loading) {
			return;
		}

		const target = visibleCount + PAGE_SIZE;
		setVisibleCount(target);
		if (rows.length < target && !walkDone) {
			fill_rows(walk, rows.length, target);
		}
	};

	/**
	 * Put new mail at the top. A new walk reads only the newest day of emails, and its rows replace
	 * that day's rows in the list. Rows already in the list keep the headers they read.
	 */
	const show_new_mail = (fromWalk: MailboxWalk, accountPath: string) => {
		create_mailbox_walk(client, accountPath)
			.next()
			.then((newest) => {
				if (walkRef.current !== fromWalk || newest === null) {
					return;
				}
				const newestPaths = new Set(newest.map((row) => row.path));
				setRows((current) => {
					// The first fill has not added the newest day yet. It will add it with the new mail.
					if (current.length === 0) {
						return current;
					}
					const known = new Map(current.map((row) => [row.path, row]));
					return [...newest.map((row) => known.get(row.path) ?? row), ...current.filter((row) => !newestPaths.has(row.path))];
				});
			})
			// Keep the list as it is. The next new email tries again.
			.catch(() => {});
	};

	const pump_row_reads = () => {
		while (rowReadsActiveRef.current < ROW_READ_CONCURRENCY) {
			const path = rowReadQueueRef.current.shift();
			if (path === undefined) {
				return;
			}

			rowReadsActiveRef.current += 1;
			read_email(client, path)
				.then(
					(email) =>
						setRows((current) =>
							current.map((row) => (row.path === path ? { ...row, headers: email.headers } : row)),
						),
					// Keep the row with the subject and day from its path.
					() => {},
				)
				.finally(() => {
					rowReadsActiveRef.current -= 1;
					pump_row_reads();
				});
		}
	};

	// Find the connected accounts once.
	useEffect(() => {
		list_accounts(client, repairedRef.current).then(
			(found) => {
				setAccounts(found.accounts);
				setAccountId(found.accounts[0]?.accountId ?? null);
			},
			(listAccountsError: unknown) => {
				setAccounts([]);
				setListError(get_error_message(listAccountsError));
			},
		);
	}, [client]);

	// Start the list again when the account changes.
	useEffect(() => {
		setRows([]);
		setDrafts(null);
		setSelection(null);
		setOpenEmail(null);
		requestedEmailRef.current = null;
		setVisibleCount(PAGE_SIZE);
		setWalkDone(false);
		setLockedFolders([]);
		setLoading(false);
		rowReadQueueRef.current = [];
		rowReadQueuedRef.current.clear();
		walkRef.current = walk;
		fillingRef.current = false;
		if (walk === null) {
			return;
		}

		fill_rows(walk, 0, PAGE_SIZE);
	}, [walk]);

	// Queue a read for each shown row that was not read yet.
	useEffect(() => {
		for (const row of rows.slice(0, visibleCount)) {
			// A locked file answers 403, so do not read it.
			if (!row.locked && row.headers === null && !rowReadQueuedRef.current.has(row.path)) {
				rowReadQueuedRef.current.add(row.path);
				rowReadQueueRef.current.push(row.path);
			}
		}
		pump_row_reads();
	}, [client, rows, visibleCount]);

	// Read this member's drafts now and each time the page becomes visible again. Drafts change only
	// through the Mail page, and its own saves and agent tools read the list again, so no timer is needed.
	// A draft changed in another tab shows up when the member comes back to this one.
	useEffect(() => {
		if (account === null || composeBlock !== null) {
			return;
		}

		const read = () => {
			if (document.visibilityState !== "visible") {
				return;
			}
			reload_drafts().catch((listError: unknown) => setDraftsError(get_error_message(listError)));
		};
		read();
		document.addEventListener("visibilitychange", read);
		return () => document.removeEventListener("visibilitychange", read);
	}, [client, account?.accountId, composeBlock]);

	// Read the drafts again while the last read failed or a draft is still being saved. A save that
	// timed out in the browser can still finish in the backend, and only a new read shows its result.
	useEffect(() => {
		if (!draftsPending) {
			return;
		}

		const timer = setInterval(() => {
			if (document.visibilityState !== "visible") {
				return;
			}
			reload_drafts().catch((listError: unknown) => setDraftsError(get_error_message(listError)));
		}, DRAFTS_RETRY_MS);
		return () => clearInterval(timer);
	}, [draftsPending]);

	// Check for new mail every minute while the page is visible, and at once when it becomes visible
	// again. The same status read renews a refused Press grant. The first check only records the
	// time, because the list was just read.
	useEffect(() => {
		if (walk === null || account === null) {
			return;
		}

		const { accountId, destinationPath } = account;
		let lastNewest: number | null = null;
		const check = () => {
			if (document.visibilityState !== "visible") {
				return;
			}
			list_accounts(client, repairedRef.current).then(
				(found) => {
					const newest = found.newestEmailAt.get(accountId);
					if (newest === undefined) {
						return;
					}
					if (lastNewest !== null && newest > lastNewest) {
						show_new_mail(walk, destinationPath);
					}
					lastNewest = newest;
				},
				// A failed check tries again on the next tick.
				() => {},
			);
		};
		check();
		const timer = setInterval(check, NEW_MAIL_POLL_MS);
		document.addEventListener("visibilitychange", check);
		return () => {
			clearInterval(timer);
			document.removeEventListener("visibilitychange", check);
		};
	}, [client, walk]);

	// Register the agent tools for as long as the page is open.
	useEffect(
		() =>
			register_mail_tools(client, {
				getView: () => viewRef.current,
				showEmail: show_email,
				showDraft: open_draft,
				refreshDrafts: reload_drafts,
			}),
		[client],
	);

	const selectedDraft =
		selection?.kind === "draft" ? (drafts ?? []).find((draft) => draft.clientDraftId === selection.id) ?? null : null;

	return (
		<div className="mail">
			<nav className="mail-rail" aria-label="Mailboxes">
				<button
					className="button is-primary"
					disabled={account === null || composeBlock !== null}
					onClick={() => start_draft({ fields: { to: [], cc: [], subject: "", body: "" }, replyToGmailMessageId: null })}
				>
					Compose
				</button>
				{composeError !== null ? (
					<p className="mail-status is-error" role="alert">
						{composeError}
					</p>
				) : null}
				{composeBlock !== null ? <p className="mail-status">{composeBlock}</p> : null}
				<button
					className="mail-rail-item"
					aria-current={folder === "all" ? "page" : undefined}
					onClick={() => setFolder("all")}
				>
					All mail
				</button>
				<button
					className="mail-rail-item"
					aria-current={folder === "drafts" ? "page" : undefined}
					onClick={() => setFolder("drafts")}
				>
					Drafts
					{drafts !== null && drafts.length > 0 ? <span className="mail-rail-count">{drafts.length}</span> : null}
				</button>
				{accounts !== null && accounts.length > 1 ? (
					<label className="mail-rail-account">
						Account
						<select value={accountId ?? ""} onChange={(event) => setAccountId(event.currentTarget.value)}>
							{accounts.map((candidate) => (
								<option key={candidate.accountId} value={candidate.accountId}>
									{candidate.emailAddress}
								</option>
							))}
						</select>
					</label>
				) : null}
			</nav>

			<section className="mail-list" aria-label={folder === "all" ? "All mail" : "Drafts"}>
				{folder === "all" ? (
					<>
						{accounts !== null && accounts.length === 0 && listError === null ? (
							<p className="mail-status">No Gmail account is connected. Connect one on the Gmail page.</p>
						) : null}
						{account !== null && lockedFolders.includes(account.destinationPath) ? (
							<p className="mail-status is-error" role="alert" data-mail-locked-folders={lockedFolders.join(",")}>
								You cannot open {account.destinationPath}, so Mail cannot show its emails. Ask a member who can
								manage this folder in Files to give you access.
							</p>
						) : lockedFolders.length > 0 ? (
							<p className="mail-status" data-mail-locked-folders={lockedFolders.join(",")}>
								Mail skipped emails in folders you cannot open: {lockedFolders.join(", ")}. Ask a member who can
								manage them in Files to give you access.
							</p>
						) : null}
						<ul className="mail-rows">
							{rows.slice(0, visibleCount).map((row) => (
								<li key={row.path}>
									<button
										className="mail-row"
										aria-current={selection?.kind === "email" && selection.path === row.path ? "true" : undefined}
										data-direction={row.headers?.direction ?? undefined}
										data-locked={row.locked ? "" : undefined}
										onClick={() => open_email(row.path)}
									>
										<span className="mail-row-from">
											{row.locked ? (
												<span className="mail-badge">Locked</span>
											) : row.headers === null
												? ""
												: row.headers.direction === "sent"
													? `To: ${sender_name(row.headers.to[0] ?? "")}`
													: sender_name(row.headers.from)}
										</span>
										<span className="mail-row-date">{row.headers ? format_date(row.headers.date) : row.day}</span>
										<span className="mail-row-subject">{row.headers?.subject ?? row.subject}</span>
									</button>
								</li>
							))}
						</ul>
						{loading ? (
							<p className="mail-status" role="status">
								Loading…
							</p>
						) : null}
						{!loading && walk !== null && (rows.length > visibleCount || !walkDone) ? (
							<button className="button mail-more" onClick={load_more}>
								Show more
							</button>
						) : null}
						{listError !== null ? (
							<p className="mail-status is-error" role="alert">
								{listError}
							</p>
						) : null}
					</>
				) : (
					<>
						{composeBlock !== null ? <p className="mail-status">{composeBlock}</p> : null}
						{draftsError !== null ? (
							<p className="mail-status is-error" role="alert">
								{draftsError}
							</p>
						) : null}
						{drafts !== null && drafts.length === 0 ? <p className="mail-status">No drafts. Ask the agent to write one.</p> : null}
						<ul className="mail-rows">
							{(drafts ?? []).map((draft) => (
								<li key={draft.clientDraftId}>
									<button
										className="mail-row"
										aria-current={selection?.kind === "draft" && selection.id === draft.clientDraftId ? "true" : undefined}
										onClick={() => open_draft(draft.clientDraftId)}
									>
										<span className="mail-row-from">
											{draft.to.length > 0 ? `To: ${addresses_text(draft.to)}` : "No recipients"}
										</span>
										<span className="mail-row-date">
											{draft.agentEditedAt !== null ? <span className="mail-badge">Agent</span> : null}
										</span>
										<span className="mail-row-subject">{draft.subject || "(no subject)"}</span>
									</button>
								</li>
							))}
						</ul>
						{moreDrafts ? <p className="mail-status">Showing the 25 newest drafts.</p> : null}
					</>
				)}
			</section>

			<main className="mail-reader">
				{notice !== null ? (
					<p className="mail-status" role="status">
						{notice}
					</p>
				) : null}
				{selection === null && notice === null ? <p className="mail-status">Choose an email or a draft.</p> : null}
				{selection?.kind === "email" ? (
					readerError !== null ? (
						<p className="mail-status is-error" role="alert">
							{readerError}
						</p>
					) : openEmail === null || openEmail.path !== selection.path ? (
						<p className="mail-status" role="status">
							Opening…
						</p>
					) : (
						<EmailReader
							email={openEmail}
							replyBlock={composeBlock}
							onReply={() => start_draft(reply_draft(openEmail))}
						/>
					)
				) : null}
				{selection?.kind === "draft" && account !== null ? (
					selectedDraft !== null && !selectedDraft.saving ? (
						<DraftEditor
							// Reload the editor only when the agent saved the draft, so an agent edit shows at
							// once. The member's own saves keep the editor and what they typed.
							key={`${selectedDraft.clientDraftId}:${selectedDraft.agentEditedAt ?? 0}`}
							client={client}
							accountId={account.accountId}
							draft={selectedDraft}
							onUnsavedChange={setUnsavedDraftId}
							onChanged={refresh_drafts}
							onClosed={(text) => {
								setSelection(null);
								setNotice(text);
								refresh_drafts();
							}}
						/>
					) : (
						<p className="mail-status" role="status">
							{/* The list is loaded, so a missing draft was deleted, sent, or is past the first 25. */}
							{drafts === null || selectedDraft?.saving
								? "Opening the draft…"
								: "This draft is not available. It may have been sent or deleted."}
						</p>
					)
				) : null}
			</main>
		</div>
	);
}

function EmailReader(props: { email: Email; replyBlock: string | null; onReply: () => void }) {
	const { email, replyBlock, onReply } = props;

	return (
		<article className="mail-email" aria-label={email.headers.subject}>
			<header className="mail-email-header">
				<h1>{email.headers.subject}</h1>
				{email.headers.senderUnconfirmed ? (
					<p className="mail-sender-warning">Gmail could not confirm this sender. The From address may be fake.</p>
				) : null}
				<dl>
					<dt>From</dt>
					<dd>{email.headers.from}</dd>
					<dt>To</dt>
					<dd>{addresses_text(email.headers.to)}</dd>
					{email.headers.cc.length > 0 ? (
						<>
							<dt>Cc</dt>
							<dd>{addresses_text(email.headers.cc)}</dd>
						</>
					) : null}
					<dt>Date</dt>
					<dd>{format_date(email.headers.date)}</dd>
				</dl>
				<div className="mail-actions">
					<button className="button" disabled={replyBlock !== null || email.headers.gmailMessageId === null} onClick={onReply}>
						Reply
					</button>
					{replyBlock !== null ? <span className="mail-draft-status">{replyBlock}</span> : null}
				</div>
			</header>
			<div className="mail-email-body">{email.body}</div>
		</article>
	);
}

function DraftEditor(props: {
	client: BonoboClient;
	accountId: string;
	draft: DraftRow;
	onUnsavedChange: (draftId: string | null) => void;
	onChanged: () => void;
	onClosed: (notice: string) => void;
}) {
	const { client, accountId, draft, onUnsavedChange, onChanged, onClosed } = props;

	const [loaded, setLoaded] = useState<DraftText | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [to, setTo] = useState("");
	const [cc, setCc] = useState("");
	const [subject, setSubject] = useState("");
	const [body, setBody] = useState("");
	const [edited, setEdited] = useState(false);
	const [busy, setBusy] = useState(false);
	const [status, setStatus] = useState<{ text: string; isError: boolean } | null>(null);
	// Count typing, so a save that ends after newer typing does not mark that typing as saved.
	const editCountRef = useRef(0);
	// A save that ends after this editor closed must not clear the mark of the next editor.
	const closedRef = useRef(false);

	const target = { accountId, clientDraftId: draft.clientDraftId };

	// Tell the page about typed text that Gmail does not have yet. An agent edit reloads the editor, so
	// the agent tools refuse to change the view while this mark is set.
	const mark_edited = () => {
		editCountRef.current += 1;
		setEdited(true);
		onUnsavedChange(draft.clientDraftId);
	};

	const run = (action: () => Promise<void>, doneText: string) => {
		setBusy(true);
		setStatus(null);
		action().then(
			() => {
				setBusy(false);
				setStatus({ text: doneText, isError: false });
			},
			(actionError: unknown) => {
				setBusy(false);
				setStatus({ text: get_error_message(actionError), isError: true });
			},
		);
	};

	const fields = (): DraftFields => ({
		to: parse_addresses(to),
		cc: parse_addresses(cc),
		subject,
		body,
	});

	// Only a save that succeeds clears the mark. After a failed save, the text lives only in this editor.
	const save = () => {
		const editCount = editCountRef.current;
		setEdited(false);
		return update_draft(client, { ...target, fields: fields(), byAgent: false }).then(() => {
			if (!closedRef.current && editCountRef.current === editCount) {
				onUnsavedChange(null);
			}
			onChanged();
		});
	};

	const handle_save = () => run(save, "Saved to Gmail");

	// Save in the background, without blocking the buttons. A click on Send right after typing must
	// still reach Send.
	const autosave = () =>
		save().then(
			() => setStatus({ text: "Saved to Gmail", isError: false }),
			(saveError: unknown) => setStatus({ text: get_error_message(saveError), isError: true }),
		);

	const handle_copy = () =>
		run(async () => {
			const current = fields();
			const text = [
				`To: ${addresses_text(current.to)}`,
				...(current.cc.length > 0 ? [`Cc: ${addresses_text(current.cc)}`] : []),
				`Subject: ${current.subject}`,
				"",
				current.body,
			].join("\n");
			await navigator.clipboard.writeText(text);
		}, "Copied");

	// Stop a pending autosave first, or it could save the draft again after the delete.
	const handle_delete = () => {
		setEdited(false);
		run(async () => {
			await delete_draft(client, accountId, draft.clientDraftId);
			onClosed("Draft deleted.");
		}, "Deleted");
	};

	// Send exactly what the editor shows. A save that lands at the same moment cannot change it.
	const handle_send = () => {
		const current = fields();
		setEdited(false);
		setBusy(true);
		setStatus({ text: "Sending…", isError: false });
		send_draft(client, { ...target, fields: current }).then(
			() => onClosed(`Sent: ${current.subject || "(no subject)"}`),
			(sendError: unknown) => {
				setBusy(false);
				// After a timeout or a lost answer, Gmail may have sent the email anyway.
				const unknown =
					!(sendError instanceof gmail_ApiError) || ["send_unknown", "service_unavailable"].includes(sendError.code);
				setStatus({
					text: unknown
						? `We could not confirm that “${current.subject || "(no subject)"}” was sent. Check Sent in Gmail before you press Send again.`
						: get_error_message(sendError),
					isError: true,
				});
			},
		);
	};

	// Load the draft text from Gmail. Drop the answer when the editor closed meanwhile.
	useEffect(() => {
		let closed = false;
		get_draft(client, accountId, draft.clientDraftId).then(
			(text) => {
				if (closed) {
					return;
				}
				setLoaded(text);
				setTo(addresses_text(text.to));
				setCc(addresses_text(text.cc));
				setSubject(text.subject);
				setBody(text.body);
			},
			(getError: unknown) => {
				if (closed) {
					return;
				}
				// The draft was sent or deleted in Gmail. The backend already dropped it from the list.
				if (getError instanceof gmail_ApiError && getError.code === "draft_gone") {
					onClosed(get_error_message(getError));
					return;
				}
				setLoadError(get_error_message(getError));
			},
		);
		return () => {
			closed = true;
		};
	}, [client, accountId, draft.clientDraftId]);

	// Save typed text a while after the member stops typing. Leaving the editor clears the timer, so
	// a late save never writes over an agent edit that reloaded the editor.
	useEffect(() => {
		if (!edited) {
			return;
		}

		const timer = setTimeout(autosave, AUTOSAVE_DELAY_MS);
		return () => clearTimeout(timer);
	}, [edited, to, cc, subject, body]);

	// A closed editor has no unsaved text, so the agent may change the view again.
	useEffect(() => {
		closedRef.current = false;
		return () => {
			closedRef.current = true;
			onUnsavedChange(null);
		};
	}, [onUnsavedChange]);

	if (loadError !== null) {
		return (
			<p className="mail-status is-error" role="alert">
				{loadError}
			</p>
		);
	}
	if (loaded === null) {
		return (
			<p className="mail-status" role="status">
				Opening the draft…
			</p>
		);
	}

	const recipients = [...parse_addresses(to), ...parse_addresses(cc)].map(bare_address);
	// Save on blur only when something changed since the last save.
	const save_on_blur = () => {
		if (edited) {
			autosave();
		}
	};

	return (
		<form
			className="mail-draft"
			aria-label="Draft"
			onSubmit={(event) => {
				event.preventDefault();
				handle_save();
			}}
		>
			{/* Fields are read-only while Save, Send, or Delete runs, so typing cannot start an autosave then. */}
			<header className="mail-draft-header">
				<h1>Draft</h1>
				{draft.agentEditedAt !== null ? <span className="mail-badge">Edited by the agent</span> : null}
			</header>
			<label className="mail-field">
				<span>To</span>
				<input value={to} readOnly={busy} onBlur={save_on_blur} onInput={(event) => {
						setTo(event.currentTarget.value);
						mark_edited();
					}} autoComplete="off" />
			</label>
			<label className="mail-field">
				<span>Cc</span>
				<input value={cc} readOnly={busy} onBlur={save_on_blur} onInput={(event) => {
						setCc(event.currentTarget.value);
						mark_edited();
					}} autoComplete="off" />
			</label>
			<label className="mail-field">
				<span>Subject</span>
				<input value={subject} readOnly={busy} onBlur={save_on_blur} onInput={(event) => {
						setSubject(event.currentTarget.value);
						mark_edited();
					}} />
			</label>
			<label className="mail-field is-body">
				<span>Body</span>
				<textarea value={body} readOnly={busy} onBlur={save_on_blur} onInput={(event) => {
						setBody(event.currentTarget.value);
						mark_edited();
					}} />
			</label>
			<p className="mail-note" data-mail-send-recipients={recipients.join(",")}>
				{recipients.length > 0 ? `Send goes to: ${recipients.join(", ")}` : "Add a recipient to send."}
			</p>
			<div className="mail-actions">
				<button className="button is-primary" type="button" disabled={busy || recipients.length === 0} onClick={handle_send}>
					Send
				</button>
				<button className="button" type="submit" disabled={busy}>
					Save
				</button>
				<button className="button" type="button" disabled={busy} onClick={handle_copy}>
					Copy
				</button>
				<button className="button" type="button" disabled={busy} onClick={handle_delete}>
					Delete
				</button>
				{status !== null ? (
					<span className={status.isError ? "mail-draft-status is-error" : "mail-draft-status"} role={status.isError ? "alert" : "status"}>
						{status.text}
					</span>
				) : null}
			</div>
			<p className="mail-note">
				This is a Gmail draft. It also shows in Gmail, where Gmail's own Send works. When the agent changes this
				draft, its version replaces text you did not save.
			</p>
		</form>
	);
}
