import { githubHeaders, installationToken, type AppCredentials } from './GithubDispatch'
import type { PendingResearch } from './PendingResearch'

/** The two tokens a research workflow may ask the broker for. The App private key never leaves the broker. */
export type WorkflowTokenKind = 'read' | 'publish'

/**
 * Read: contents read on exactly the repositories that the workspace's `workspace.json` lists.
 * Publish: pull requests and issues write on the one repository the workflow runs in.
 */
const GRANTS = {
	read: { permissions: { contents: 'read' } },
	publish: { permissions: { pull_requests: 'write', issues: 'write' } },
} as const

const WORKSPACE_ID = /^[a-z0-9][a-z0-9-]*$/
const GITHUB_NAME = /^[A-Za-z0-9._-]+$/

/**
 * The repository names in `workspace.json`, as a list for the token request. It throws on anything unclear, so the
 * token is never wider than the list: a missing file, bad JSON, an empty list, an entry that is not `owner/name`,
 * or an owner other than the workspace repository's owner.
 */
const parseRepositoryNames = (text: string, owner: string): ReadonlyArray<string> => {
	let repos: unknown
	try {
		repos = (JSON.parse(text) as { readonly repos?: unknown }).repos
	} catch {
		throw new Error('workspace.json is not valid JSON')
	}
	if (!Array.isArray(repos) || repos.length === 0) throw new Error('workspace.json has no repos list')
	return repos.map((entry) => {
		const parts = typeof entry === 'string' ? entry.split('/') : []
		const [entryOwner, name] = parts
		if (parts.length !== 2 || entryOwner === undefined || name === undefined || !GITHUB_NAME.test(name) || !GITHUB_NAME.test(entryOwner)) {
			throw new Error('workspace.json has a repo that is not owner/name')
		}
		if (entryOwner.toLowerCase() !== owner.toLowerCase()) throw new Error('workspace.json lists a repo of another owner')
		return name
	})
}

/** Make a token for a verified workflow run. `fetchImpl` is for tests. */
export type MintWorkflowToken = (kind: WorkflowTokenKind, pending: PendingResearch) => Promise<{ readonly token: string }>

export const makeWorkflowTokenMinter = (credentials: AppCredentials, fetchImpl: typeof fetch = fetch): MintWorkflowToken => {
	const origin = credentials.apiOrigin ?? 'https://api.github.com'
	const installation = (pending: PendingResearch) => Number(pending.installationId)

	/** Read `workspace.json` with a token that reaches only the workspace repository. */
	const repositoryNames = async (pending: PendingResearch): Promise<ReadonlyArray<string>> => {
		const { workspace } = pending
		if (workspace === undefined || !WORKSPACE_ID.test(workspace)) throw new Error('the run has no valid workspace')
		const { token } = await installationToken(credentials, installation(pending), {
			permissions: GRANTS.read.permissions,
			repositories: [pending.repository],
			fetchImpl,
		})
		const response = await fetchImpl(`${origin}/repos/${pending.owner}/${pending.repository}/contents/workspaces/${workspace}/workspace.json`, {
			headers: { ...githubHeaders(token), accept: 'application/vnd.github.raw+json' },
		})
		if (!response.ok) throw new Error(`workspace.json answered ${response.status}`)
		return parseRepositoryNames(await response.text(), pending.owner)
	}

	return async (kind, pending) => {
		const repositories = kind === 'publish' ? [pending.repository] : await repositoryNames(pending)
		const { token } = await installationToken(credentials, installation(pending), {
			permissions: GRANTS[kind].permissions,
			repositories,
			fetchImpl,
		})
		return { token }
	}
}
