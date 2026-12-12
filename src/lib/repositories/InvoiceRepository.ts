import { db } from '@/lib/database/client'
import dayjs from 'dayjs'
import { logger } from '@/lib/utils/logger'
import type { UserContext } from '@/lib/auth/types'

/**
 * Convert MM-DD-YYYY date format to YYYY-MM-DD for database
 */
function formatDateForDB(dateString: string): string {
  if (dateString.includes('-') && dateString.length === 10) {
    const parts = dateString.split('-')
    if (parts.length === 3 && parts[0].length === 2) {
      // MM-DD-YYYY format
      return `${parts[2]}-${parts[0]}-${parts[1]}`
    }
    // Already in YYYY-MM-DD format
    return dateString
  }
  
  // Try parsing with dayjs
  const parsed = dayjs(dateString)
  return parsed.isValid() ? parsed.format('YYYY-MM-DD') : dateString
}

// Types for invoice management
export interface Invoice {
  invoice_id: number
  vendor: string
  sale_date: string
  first_name: string
  last_name: string
  address: string
  city: string
  status: string
  amount: number
  agentid: number
  issue_date: string
  wkending: string
  created_at?: Date
  updated_at?: Date
  custom_fields?: Record<string, unknown> | null
}

export interface Override {
  ovrid: number
  vendor_id: number
  name: string
  sales: number
  commission: number
  total: number
  agentid: number
  issue_date: string
  wkending: string
  created_at?: Date
  updated_at?: Date
}

export interface Expense {
  expid: number
  vendor_id: number
  type: string
  amount: number
  notes: string
  agentid: number
  issue_date: string
  wkending: string
  created_at?: Date
  updated_at?: Date
}

export interface InvoicePageResources {
  agents: Array<{
    id: number
    name: string
    sales_id1?: string
  }>
  vendors: Array<{
    id: number
    name: string
  }>
  issueDates: string[] // Array of formatted dates (MM-DD-YYYY)
}

export interface InvoiceSearchParams {
  agentId?: number
  vendorId?: number
  issueDate?: string
}

export interface InvoiceDetail {
  invoices: Invoice[]
  overrides: Override[]
  expenses: Expense[]
  employee: {
    id: number
    name: string
    sales_id1?: string
  }
  vendor: {
    id: number
    name: string
  }
  issueDate: string
  weekending: string
}

export interface InvoiceSaveRequest {
  agentId: number
  vendorId: number
  issueDate: string
  weekending: string
  changedBy?: number // User ID who made the changes (for audit)
  changeReason?: string // Optional reason for the change
  ipAddress?: string // IP address for audit trail
  sales: Array<{
    invoiceId?: number
    saleDate: string
    firstName: string
    lastName: string
    address: string
    city: string
    status: string
    amount: number
    custom_fields?: Record<string, unknown>
    // snake_case aliases sent by the form
    sale_date?: string
    first_name?: string
    last_name?: string
  }>
  overrides: Array<{
    overrideId?: number
    name: string
    sales: number
    commission: number
    total: number
  }>
  expenses: Array<{
    expenseId?: number
    type: string
    amount: number
    notes: string
  }>
  pendingDeletes?: {
    sales?: number[]
    overrides?: number[]
    expenses?: number[]
  }
}

export interface InvoiceSaveResult {
  sales: Invoice[]
  overrides: Override[]
  expenses: Expense[]
  payroll: {
    id: number
    agent_id: number
    agent_name: string
    amount: number
    vendor_id: number
    pay_date: string
    is_paid: boolean
  }
}

export class InvoiceRepository {
  /**
   * Get resources needed for invoice page (agents, vendors, upcoming issue dates)
   */
  async getInvoicePageResources(userContext: UserContext): Promise<InvoicePageResources> {
    if (!userContext.isAdmin && !userContext.isManager) {
      throw new Error('Insufficient permissions')
    }

    // Get active employees.
    // Fail closed: a non-admin manager's agent list is exactly their direct
    // reports. With zero direct reports the list must be empty — never fall
    // through to an unfiltered query over every active employee. The query is
    // skipped entirely in that case (an `IN ()` predicate is invalid MySQL).
    const managedEmployeeIds = userContext.managedEmployeeIds ?? []
    let agents: Array<{ id: number; name: string; sales_id1: string }> = []

    if (userContext.isAdmin || managedEmployeeIds.length > 0) {
      let agentQuery = db
        .selectFrom('employees')
        .select(['id', 'name', 'sales_id1'])
        .where('is_active', '=', 1)
        .where('hidden_payroll', '=', 0)

      if (!userContext.isAdmin) {
        agentQuery = agentQuery.where('id', 'in', managedEmployeeIds)
      }

      agents = await agentQuery
        .orderBy('name', 'asc')
        .execute()
    }

    // Get active vendors
    const vendors = await db
      .selectFrom('vendors')
      .select(['id', 'name'])
      .where('is_active', '=', 1)
      .orderBy('name', 'asc')
      .execute()

    // Generate next 6 Wednesdays
    const issueDates = []
    for (let i = 0; i < 6; i++) {
      const wednesday = dayjs().day(3).add(i, 'week') // 3 = Wednesday
      issueDates.push(wednesday.format('MM-DD-YYYY'))
    }

    return {
      agents: agents.map(agent => ({
        id: agent.id,
        name: agent.name,
        sales_id1: agent.sales_id1 || undefined
      })),
      vendors: vendors.map(vendor => ({
        id: vendor.id,
        name: vendor.name
      })),
      issueDates
    }
  }

  /**
   * Get invoice detail for editing
   */
  async getInvoiceDetail(agentId: number, vendorId: number, issueDate: string, userContext: UserContext): Promise<InvoiceDetail | null> {
    if (!userContext.isAdmin && !userContext.isManager) {
      throw new Error('Insufficient permissions')
    }
    if (!userContext.isAdmin && userContext.isManager) {
      if (!userContext.managedEmployeeIds?.includes(agentId)) {
        throw new Error('Access denied: agent not in your direct reports')
      }
    }

    logger.log('🔍 Repository - getInvoiceDetail called with:', { agentId, vendorId, issueDate })

    agentId = Number(agentId);
    issueDate = dayjs(issueDate, 'MM-DD-YYYY').format('YYYY-MM-DD');

    // Get invoices using MySQL date function to handle the date comparison
    let invoices = await db
      .selectFrom('invoices')
      .selectAll()
      .where('agentid', '=', agentId)
      .where('vendor', '=', `${vendorId}`)
      .where(({ eb }) => eb.fn('DATE', ['issue_date']), '=', issueDate)
      .execute()

    logger.log('💾 Repository - Found invoices:', invoices.length)

    if (invoices.length === 0) {
      invoices = [{
        invoice_id: 0,
        vendor: `${vendorId}`,
        sale_date: new Date(),
        first_name: '',
        last_name: '',
        address: '',
        city: '',
        status: '',
        amount: `${0}`,
        agentid: agentId,
        issue_date: new Date(),
        wkending: new Date(),
        created_at: new Date(),
        updated_at: new Date(),
        custom_fields: null
      }]
    }

    // Get overrides using MySQL date function
    const overrides = await db
      .selectFrom('overrides')
      .selectAll()
      .where('agentid', '=', agentId)
      .where('vendor_id', '=', vendorId)
      .where(({ eb }) => eb.fn('DATE', ['issue_date']), '=', issueDate)
      .execute()

    // Get expenses using MySQL date function
    const expenses = await db
      .selectFrom('expenses')
      .selectAll()
      .where('agentid', '=', agentId)
      .where('vendor_id', '=', vendorId)
      .where(({ eb }) => eb.fn('DATE', ['issue_date']), '=', issueDate)
      .execute()

    // Get employee info
    const employee = await db
      .selectFrom('employees')
      .select(['id', 'name', 'sales_id1'])
      .where('id', '=', agentId)
      .executeTakeFirst()

    // Get vendor info
    const vendor = await db
      .selectFrom('vendors')
      .select(['id', 'name'])
      .where('id', '=', vendorId)
      .executeTakeFirst()

    // Get paystub info to get the weekending date from paystubs table
    const paystub = await db
      .selectFrom('paystubs')
      .select(['weekend_date'])
      .where('agent_id', '=', agentId)
      .where('vendor_id', '=', vendorId)
      .where(({ eb }) => eb.fn('DATE', ['issue_date']), '=', issueDate)
      .executeTakeFirst()

    if (!employee || !vendor) {
      return null
    }

    // Use weekending from paystubs table if available, otherwise fallback to invoice wkending
    const weekendingDate = paystub?.weekend_date 
      ? dayjs(paystub.weekend_date).format('MM-DD-YYYY')
      : (invoices[0] ? dayjs(invoices[0].wkending).format('MM-DD-YYYY') : '')

    return {
      invoices: invoices.map(inv => ({
        invoice_id: inv.invoice_id,
        vendor: inv.vendor,
        sale_date: dayjs(inv.sale_date).format('MM-DD-YYYY'),
        first_name: inv.first_name,
        last_name: inv.last_name,
        address: inv.address,
        city: inv.city,
        status: inv.status,
        amount: parseFloat(inv.amount),
        agentid: inv.agentid,
        issue_date: dayjs(inv.issue_date).format('YYYY-MM-DD'),
        wkending: dayjs(inv.wkending).format('YYYY-MM-DD'),
        created_at: inv.created_at || undefined,
        updated_at: inv.updated_at || undefined,
        custom_fields: inv.custom_fields
          ? (typeof inv.custom_fields === 'string' ? JSON.parse(inv.custom_fields) : inv.custom_fields)
          : undefined
      })),
      overrides: overrides.map(ovr => ({
        ovrid: ovr.ovrid,
        vendor_id: ovr.vendor_id,
        name: ovr.name,
        sales: ovr.sales,
        commission: parseFloat(ovr.commission.toString()),
        total: parseFloat(ovr.total.toString()),
        agentid: ovr.agentid,
        issue_date: dayjs(ovr.issue_date).format('YYYY-MM-DD'),
        wkending: dayjs(ovr.wkending).format('YYYY-MM-DD'),
        created_at: ovr.created_at || undefined,
        updated_at: ovr.updated_at || undefined
      })),
      expenses: expenses.map(exp => ({
        expid: exp.expid,
        vendor_id: exp.vendor_id,
        type: exp.type,
        amount: parseFloat(exp.amount.toString()),
        notes: exp.notes,
        agentid: exp.agentid,
        issue_date: dayjs(exp.issue_date).format('YYYY-MM-DD'),
        wkending: dayjs(exp.wkending).format('YYYY-MM-DD'),
        created_at: exp.created_at || undefined,
        updated_at: exp.updated_at || undefined
      })),
      employee: {
        id: employee.id,
        name: employee.name,
        sales_id1: employee.sales_id1 || undefined
      },
      vendor: {
        id: vendor.id,
        name: vendor.name
      },
      issueDate: dayjs(invoices[0].issue_date).format('MM-DD-YYYY'),
      weekending: weekendingDate
    }
  }


}

export const invoiceRepository = new InvoiceRepository()
