BEGIN;

CREATE TABLE IF NOT EXISTS public.company_expenses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  description text,
  amount numeric NOT NULL CHECK (amount > 0),
  category text NOT NULL,
  expense_date date NOT NULL,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
  receipt_url text,
  created_by uuid NOT NULL,
  created_by_founder_id uuid,
  approved_by uuid,
  approved_by_founder_id uuid,
  rejection_reason text,
  paid_at timestamptz,
  paid_account text NOT NULL DEFAULT '1010',
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.company_expenses ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS company_expenses_date_idx
  ON public.company_expenses (expense_date DESC, created_at DESC);

-- Keep legacy company IDs so existing receipt paths and Books links still resolve.
-- Copy before enabling the triggers so historical expenses are not posted or announced again.
DROP TRIGGER IF EXISTS books_connect_company_expenses ON public.company_expenses;
DROP TRIGGER IF EXISTS superadmin_notification_source_event ON public.company_expenses;
INSERT INTO public.company_expenses (
  id, title, description, amount, category, expense_date, status, receipt_url,
  created_by, created_by_founder_id, approved_by, approved_by_founder_id,
  rejection_reason, paid_at, paid_account, created_at
)
SELECT
  id, title, description, amount, category,
  COALESCE(expense_date, (created_at AT TIME ZONE 'Asia/Kolkata')::date),
  CASE WHEN lower(status) = 'paid' THEN 'APPROVED' ELSE upper(status) END,
  receipt_url, created_by, created_by_founder_id, approved_by, approved_by_founder_id,
  rejection_reason,
  CASE WHEN lower(status) = 'paid' THEN COALESCE(paid_at, updated_at, created_at) ELSE paid_at END,
  paid_account, created_at
FROM public.expenses
WHERE school_id IS NULL
ON CONFLICT (id) DO NOTHING;

DROP TRIGGER IF EXISTS books_connect_expenses ON public.expenses;
CREATE TRIGGER books_connect_company_expenses
  AFTER INSERT OR UPDATE OR DELETE ON public.company_expenses
  FOR EACH ROW EXECUTE FUNCTION public.books_finance_source_trigger('expense');

DO $$
BEGIN
  IF to_regprocedure('public.superadmin_notification_capture()') IS NOT NULL THEN
    CREATE TRIGGER superadmin_notification_source_event
      AFTER INSERT OR UPDATE ON public.company_expenses
      FOR EACH ROW EXECUTE FUNCTION public.superadmin_notification_capture('approvals', '', '/console/expenses', 'Expense');
  END IF;

  IF to_regclass('storage.buckets') IS NOT NULL THEN
    INSERT INTO storage.buckets (id, name, public)
    VALUES ('expense-receipts', 'expense-receipts', false)
    ON CONFLICT (id) DO NOTHING;
  END IF;
END $$;

COMMIT;
