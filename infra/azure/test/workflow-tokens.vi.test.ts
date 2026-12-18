import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import { makeWorkflowTokenMinter } from '../src/WorkflowTokens'

const { privateKey } = generateKeyPairSync('rsa', {
	modulusLength: 2048,
	privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
	publicKeyEncoding: { type: 'spki', format: 'pem' },
})

const pending = {
	deliveryId: 'd',
	repositoryId: '8',
	installationId: '7',
	owner: 'acme',
	repository: 'web',
	accessToken: 'task-password',
	expiresAt: 0,
}

interface Call {
	readonly url: string
	readonly body: unknown
}

/** A fake GitHub: token requests answer 201 with a token named by their order; the contents call answers `workspaceJson`. */
const fakeGithub = (workspaceJson: { status: number; text: string }) => {
	const calls: Call[] = []
	const fetchImpl = (async (url: string, init: RequestInit) => {
		calls.push({ url, body: init.body === undefined ? undefined : JSON.parse(init.body as string) })
		if (url.includes('/access_tokens')) return new Response(JSON.stringify({ token: `ghs_${calls.length}` }), { status: 201 })
		return new Response(workspaceJson.text, { status: workspaceJson.status })
	}) as unknown as typeof fetch
	return { calls, fetchImpl }
}

const withRepos = (repos: unknown) => ({ status: 200, text: JSON.stringify({ project: 4, repos }) })
const GOOD = withRepos(['acme/core', 'acme/water'])
const inWorkspace = { ...pending, workspace: 'be' }

const mint = async (kind: 'read' | 'publish', record: typeof pending & { workspace?: string }, github = fakeGithub(GOOD)) => {
	const result = await makeWorkflowTokenMinter({ appId: '123', privateKey }, github.fetchImpl)(kind, record)
	return { calls: github.calls, result }
}

describe('workflow tokens', () => {
	it('mints a publish token limited to the one repository', async () => {
		const { calls } = await mint('publish', pending)
		expect(calls[0]!.body).toEqual({ permissions: { pull_requests: 'write', issues: 'write' }, repositories: ['web'] })
	})

	describe('read', () => {
		it('limits the token to the repos in workspace.json, with contents read only', async () => {
			const { calls, result } = await mint('read', inWorkspace)
			expect(result).toEqual({ token: 'ghs_3' })
			expect(calls).toHaveLength(3)
			// 1: a small token to read workspace.json from the workspace repo only.
			expect(calls[0]!.body).toEqual({ permissions: { contents: 'read' }, repositories: ['web'] })
			// 2: the file itself.
			expect(calls[1]!.url).toBe('https://api.github.com/repos/acme/web/contents/workspaces/be/workspace.json')
			// 3: the real token.
			expect(calls[2]!.body).toEqual({ permissions: { contents: 'read' }, repositories: ['core', 'water'] })
		})

		const refusals: ReadonlyArray<[string, typeof pending & { workspace?: string }, ReturnType<typeof fakeGithub>]> = [
			['the record has no workspace', pending, fakeGithub(GOOD)],
			['the workspace id has odd characters', { ...pending, workspace: '../x' }, fakeGithub(GOOD)],
			['workspace.json is missing', inWorkspace, fakeGithub({ status: 404, text: 'nope' })],
			['workspace.json is not JSON', inWorkspace, fakeGithub({ status: 200, text: '{oops' })],
			['repos is missing', inWorkspace, fakeGithub({ status: 200, text: '{"project":4}' })],
			['repos is empty', inWorkspace, fakeGithub(withRepos([]))],
			['repos is not a list', inWorkspace, fakeGithub(withRepos('acme/core'))],
			['an entry is not owner/name', inWorkspace, fakeGithub(withRepos(['core']))],
			['an entry has a different owner', inWorkspace, fakeGithub(withRepos(['acme/core', 'evil/steal']))],
			['a name has odd characters', inWorkspace, fakeGithub(withRepos(['acme/core?x=1']))],
			['an entry is not a string', inWorkspace, fakeGithub(withRepos([7]))],
		]
		it.each(refusals)('refuses, and makes no wide token, when %s', async (_name, record, github) => {
			await expect(mint('read', record, github)).rejects.toThrow()
			// Never a token without a repository list: any token made here is the small one.
			for (const call of github.calls.filter((c) => c.url.includes('/access_tokens'))) {
				expect((call.body as { repositories?: unknown }).repositories).toEqual(['web'])
			}
		})
	})
})
