import type { Metadata } from "next";

import { ExpenseApprovals } from "./expense-approvals";

export const metadata: Metadata = {
  title: "Expense approvals",
  robots: "noindex",
};

export const dynamic = "force-static";

export default function ExpenseApprovalsPage() {
  return <ExpenseApprovals />;
}
