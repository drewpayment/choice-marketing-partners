/**
 * @jest-environment node
 */

/**
 * Password-reset chain behavior: request throttling, awaited email render,
 * and single-use (latest-wins) token consumption.
 *
 * The fake db is a call-order queue: every terminal call (executeTakeFirst /
 * execute) shifts the next queued result, so tests describe the exact sequence
 * of queries a route must make.
 */

const mockSend = jest.fn()

jest.mock('resend', () => ({
  Resend: class {
    emails = { send: (...args: unknown[]) => mockSend(...args) }
  },
}))

jest.mock('@react-email/render', () => ({
  render: jest.fn(async () => '<html/>'),
}))

let mockQueue: unknown[] = []
const mockOps: string[] = []

function mockChain(table: string, op: string) {
  mockOps.push(`${op}:${table}`)
  const chain: Record<string, unknown> = {}
  for (const m of ['select', 'where', 'orderBy', 'limit', 'set', 'values', 'returning']) {
    chain[m] = () => chain
  }
  chain.executeTakeFirst = () => Promise.resolve(mockQueue.shift())
  chain.execute = () => Promise.resolve(mockQueue.shift())
  return chain
}

jest.mock('@/lib/database/client', () => ({
  db: {
    selectFrom: (table: string) => mockChain(table, 'select'),
    insertInto: (table: string) => mockChain(table, 'insert'),
    updateTable: (table: string) => mockChain(table, 'update'),
    deleteFrom: (table: string) => mockChain(table, 'delete'),
    fn: { count: () => ({ as: () => 'count' }) },
  },
}))

import { POST as requestReset } from '../request-reset/route'
import { POST as resetPassword } from '../reset-password/route'
import { generatePasswordResetToken } from '@/lib/auth/password-reset'

const USER = { id: 1, email: 'user@test.com', password: 'hashed' }
const ACTIVE_EMPLOYEE = { id: 1, is_active: 1 }

function postRequest(body: unknown): Request {
  return new Request('http://localhost/api/auth/x', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  mockQueue = []
  mockOps.length = 0
  mockSend.mockClear()
})

describe('POST /api/auth/request-reset', () => {
  it('refuses a second email within the 10-minute window', async () => {
    mockQueue = [USER, ACTIVE_EMPLOYEE, { count: '1' }]

    const res = await requestReset(postRequest({ email: 'user@test.com' }))

    expect(res.status).toBe(200)
    expect(mockSend).not.toHaveBeenCalled()
    expect(mockOps).not.toContain('insert:password_resets')
  })

  it('supersedes prior tokens and awaits the email render', async () => {
    mockQueue = [USER, ACTIVE_EMPLOYEE, { count: '0' }]

    const res = await requestReset(postRequest({ email: 'user@test.com' }))

    expect(res.status).toBe(200)
    expect(mockSend).toHaveBeenCalledTimes(1)
    // If the route forgot `await`, html would be a Promise, not the string.
    expect(mockSend.mock.calls[0][0]).toMatchObject({ html: '<html/>' })
    expect(mockOps).toEqual([
      'select:users',
      'select:employees',
      'select:password_resets',
      'delete:password_resets',
      'insert:password_resets',
    ])
  })
})

describe('POST /api/auth/reset-password', () => {
  const token = generatePasswordResetToken('user@test.com', '1')

  it('rejects a valid-looking token with no live row (used or superseded)', async () => {
    mockQueue = [USER, ACTIVE_EMPLOYEE, undefined]

    const res = await resetPassword(
      postRequest({ token, password: 'newpassword123' })
    )

    expect(res.status).toBe(400)
    expect(mockOps).not.toContain('update:users')
  })

  it('resets the password and consumes the token', async () => {
    mockQueue = [USER, ACTIVE_EMPLOYEE, { token: 'any' }, undefined, undefined]

    const res = await resetPassword(
      postRequest({ token, password: 'newpassword123' })
    )

    expect(res.status).toBe(200)
    expect(mockOps).toContain('update:users')
    expect(mockOps).toContain('delete:password_resets')
    expect(mockQueue).toHaveLength(0)
  })
})
