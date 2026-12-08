"use client";
import type { ComponentProps } from "react";
import { useRouter } from "next/navigation";

export function ScreenButton({
  destination,
  ...props
}: ComponentProps<"button"> & { destination: string }) {
  const router = useRouter();
  return <button {...props} onClick={() => router.push(destination)} />;
}
