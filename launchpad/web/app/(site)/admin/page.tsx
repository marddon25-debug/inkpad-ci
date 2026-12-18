import type { Metadata } from "next";
import { BadgeAdmin } from "@/components/BadgeAdmin";
import { FeedModeration } from "@/components/FeedModeration";

export const metadata: Metadata = {
  title: "Badge admin",
  description: "Review KYC applications and grant or revoke platform badges.",
};

export default function AdminPage() {
  return (
    <div className="space-y-4">
      <BadgeAdmin />
      <FeedModeration />
    </div>
  );
}
