/**
 * @jest-environment node
 *
 * NextAuth `authorize` must refuse explicitly deactivated employee accounts
 * while leaving subscriber accounts (billing customers, no active-employee
 * requirement) and active employees unaffected.
 *
 * Same fake-driver harness as config.email-normalization.test.ts: a real
 * Kysely instance whose driver replays canned rows per table.
 */
/* eslint-disable no-var */
var userRows: Record<string, unknown>[]
var employeeRows: Record<string, unknown>[]
var subscriberRows: Record<string, unknown>[]
/* eslint-enable no-var */

jest.mock('@/lib/database/client', () => {
  const {
    Kysely,
    MysqlAdapter,
    MysqlIntrospector,
    MysqlQueryCompiler,
  } = jest.requireActual('kysely')

  userRows = []
  employeeRows = []
  subscriberRows = []

  const connection = {
    async executeQuery(compiled: { sql: string; parameters: readonly unknown[] }) {
      if (compiled.sql.includes('from `subscriber_user`')) return { rows: subscriberRows }
      if (compiled.sql.includes('from `employees`')) return { rows: employeeRows }
      if (compiled.sql.includes('from `users`')) return { rows: userRows }
      return { rows: [] }
    },
    async *streamQuery() {},
  }

  return {
    db: new Kysely({
      dialect: {
        createAdapter: () => new MysqlAdapter(),
        createDriver: () => ({
          async init() {},
          async acquireConnection() {
            return connection
          },
          async beginTransaction() {},
          async commitTransaction() {},
          async rollbackTransaction() {},
          async releaseConnection() {},
          async destroy() {},
        }),
        createIntrospector: (kysely: never) => new MysqlIntrospector(kysely),
        createQueryCompiler: () => new MysqlQueryCompiler(),
      },
    }),
  }
})

jest.mock('@/lib/utils/logger', () => ({
  logger: { error: jest.fn(), info: jest.fn(), warn: jest.fn() },
}))

import bcrypt from 'bcryptjs'
import { authOptions } from '../config'

const PASSWORD_HASH = bcrypt.hashSync('password123', 4)

type Authorize = (
  credentials: Record<string, string> | undefined
) => Promise<unknown>

function getAuthorize(): Authorize {
  const provider = authOptions.providers[0] as unknown as {
    authorize?: Authorize
    options?: { authorize?: Authorize }
  }
  const authorize = provider?.options?.authorize
  if (typeof authorize !== 'function') {
    throw new Error('credentials provider is not the first configured provider')
  }
  return authorize
}

const CREDENTIALS = { email: 'employee@test.com', password: 'password123' }

const USER_ROW = { id: 1, email: 'employee@test.com', password: PASSWORD_HASH, name: 'E' }

function employeeRow(isActive: number) {
  return {
    employee_id: 1,
    employee_name: 'E',
    employee_email: 'employee@test.com',
    is_admin: 0,
    is_mgr: 0,
    is_super_admin: 0,
    is_active: isActive,
    sales_id1: null,
    sales_id2: null,
    sales_id3: null,
  }
}

describe('NextAuth authorize — deactivation gate', () => {
  beforeEach(() => {
    userRows = [USER_ROW]
    employeeRows = [employeeRow(1)]
    subscriberRows = []
  })

  it('rejects a deactivated employee with no subscriber link', async () => {
    employeeRows = [employeeRow(0)]

    await expect(getAuthorize()(CREDENTIALS)).resolves.toBeNull()
  })

  it('still signs in a deactivated employee who is a subscriber', async () => {
    employeeRows = [employeeRow(0)]
    subscriberRows = [{ subscriber_id: 7 }]

    const result = (await getAuthorize()(CREDENTIALS)) as {
      isSubscriber: boolean
      isActive: boolean
    }
    expect(result).not.toBeNull()
    expect(result.isSubscriber).toBe(true)
    expect(result.isActive).toBe(true)
  })

  it('still signs in an active employee', async () => {
    const result = (await getAuthorize()(CREDENTIALS)) as { isActive: boolean }
    expect(result).not.toBeNull()
    expect(result.isActive).toBe(true)
  })
})
