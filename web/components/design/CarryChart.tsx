"use client";
import GridChart from "./GridChart";
import type { PerpChartProps } from "../market/PerpChart";

export default function CarryChart(props: Omit<PerpChartProps, "marks" | "levels">) {
  return <GridChart {...props} showLiquidation />;
}
