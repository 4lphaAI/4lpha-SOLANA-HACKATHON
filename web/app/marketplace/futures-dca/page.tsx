import { redirect } from "next/navigation";

export const metadata = { title: "Marketplace, filtered to Futures DCA" };

export default async function Page({searchParams}: {searchParams: Promise<{page?: string; market?: string}>}) {
  const {page, market} = await searchParams;
  const query = new URLSearchParams({family: "dca"});
  if (page) query.set("page", page);
  if (market) query.set("market", market);
  redirect("/?" + query);
}
