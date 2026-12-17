import type { Metadata } from "next";

import { ManagerExpenses } from "./manager-expenses";

export const metadata: Metadata = {
  title: "Expense requests",
  robots: "noindex",
};

export const dynamic = "force-static";

export default function ManagerExpensesPage() {
  return <ManagerExpenses />;
}
