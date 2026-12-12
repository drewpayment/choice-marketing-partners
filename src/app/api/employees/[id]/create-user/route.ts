import { NextRequest, NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth/config'
import { db } from '@/lib/database/client'
import bcrypt from 'bcryptjs'
import { z } from 'zod'
import { sendWelcomeEmail } from '@/lib/services/email'
import { logger } from '@/lib/utils/logger'
import { normalizeEmail } from '@/lib/utils/email'

// Generate secure random password
function generatePassword(length: number = 10): string {
  const charset = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*'
  let password = ''
  const randomValues = new Uint8Array(length)
  crypto.getRandomValues(randomValues)

  for (let i = 0; i < length; i++) {
    password += charset[randomValues[i] % charset.length]
  }

  return password
}

const createUserSchema = z.object({
  role: z.enum(['admin', 'author', 'subscriber']),
})

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Check authentication
    const session = await getServerSession(authOptions)
    if (!session?.user?.isAdmin) {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      )
    }

    // Validate request body
    const body = await request.json()
    const { role } = createUserSchema.parse(body)

    const resolvedParams = await params
    const employeeId = parseInt(resolvedParams.id, 10)
    if (isNaN(employeeId)) {
      return NextResponse.json(
        { error: 'Invalid employee id' },
        { status: 400 }
      )
    }

    // Check if employee exists
    const employee = await db
      .selectFrom('employees')
      .select(['id', 'name', 'email'])
      .where('id', '=', employeeId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()

    if (!employee) {
      return NextResponse.json(
        { error: 'Employee not found' },
        { status: 404 }
      )
    }

    // Check if user already exists for this employee via employee_user link
    const existingLink = await db
      .selectFrom('employee_user')
      .select('user_id')
      .where('employee_id', '=', employeeId)
      .executeTakeFirst()

    if (existingLink) {
      return NextResponse.json(
        { error: 'User account already exists for this employee' },
        { status: 409 }
      )
    }

    // Canonical form of the employee's stored address. Used for BOTH the
    // "does a login already exist?" probe below and the login row this route
    // may go on to create — probing one string while writing another would,
    // on a case-sensitive engine, miss an existing mixed-case login and then
    // collide with `users_email_unique` on the insert.
    const loginEmail = normalizeEmail(employee.email)

    // Check if a user row already exists (by id or email) without an employee_user link
    // This handles the case where users.id = employees.id but employee_user was never created
    const existingUser = await db
      .selectFrom('users')
      .select(['uid', 'id', 'email', 'role'])
      .where((eb) =>
        eb.or([
          eb('id', '=', employeeId),
          eb('email', '=', loginEmail),
        ])
      )
      .executeTakeFirst()

    if (existingUser) {
      // User row exists but no employee_user link — just create the link
      await db
        .insertInto('employee_user')
        .values({
          employee_id: employeeId,
          user_id: existingUser.uid,
        })
        .execute()

      // Optionally update the role if the admin selected a different one
      if (existingUser.role !== role) {
        await db
          .updateTable('users')
          .set({ role, updated_at: new Date() })
          .where('uid', '=', existingUser.uid)
          .execute()
      }

      return NextResponse.json({
        success: true,
        message: 'User account already existed and has been linked to this employee',
        user: {
          id: existingUser.uid,
          email: existingUser.email,
          role: role,
        },
      })
    }

    // No existing user — create a new one
    const password = generatePassword(10)
    const hashedPassword = await bcrypt.hash(password, 12)

    // Create user and link to employee in a transaction
    const result = await db.transaction().execute(async (trx) => {
      // Create user. Postgres never populates InsertResult.insertId — return
      // the PK instead.
      const userInsertResult = await trx
        .insertInto('users')
        .values({
          id: employeeId,
          email: loginEmail,
          name: employee.name,
          password: hashedPassword,
          role: role,
          created_at: new Date(),
          updated_at: new Date(),
        })
        .returning('uid')
        .executeTakeFirstOrThrow()

      const userId = userInsertResult.uid

      // Link employee to user
      await trx
        .insertInto('employee_user')
        .values({
          employee_id: employeeId,
          user_id: userId,
        })
        .execute()

      // Query the created user
      const user = await trx
        .selectFrom('users')
        .select(['uid as id', 'email', 'role'])
        .where('uid', '=', userId)
        .executeTakeFirstOrThrow()

      return user
    })

    // Send welcome email
    try {
      await sendWelcomeEmail({
        // Same canonical address that was just stored as the login, so the
        // credentials in the email match the row (and a padded stored value
        // cannot produce an undeliverable recipient).
        to: loginEmail,
        name: employee.name,
        password: password,
      })
    } catch (emailError) {
      logger.error('Failed to send welcome email:', emailError)
      // Don't fail the request if email fails
    }

    return NextResponse.json({
      success: true,
      message: 'User account created successfully',
      password: password, // Return password for UI display (shown once)
      user: {
        id: result.id,
        email: result.email,
        role: result.role,
      },
    })
  } catch (error) {
    logger.error('Error creating user:', error)

    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Invalid request data', details: error.issues },
        { status: 400 }
      )
    }

    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}
