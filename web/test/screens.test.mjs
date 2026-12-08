import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import config from "../next.config.mjs";

const redirects = await config.redirects();
const appDirectory = new URL("../app/", import.meta.url);
const destinations = new Set(redirects.map(({ destination }) => destination));

describe("Claude Design screen routes", () => {
  for (const { source, destination } of redirects) {
    it("opens " + source + " at " + destination, () => {
      const page = fileURLToPath(
        new URL(
          [destination.slice(1), "page.tsx"].filter(Boolean).join("/"),
          appDirectory,
        ),
      );
      expect(existsSync(page)).toBe(true);
      for (const match of readFileSync(page, "utf8").matchAll(
        /(?:href|destination)=\{"(\/[^"]*)"\}/g,
      )) {
        expect(destinations.has(match[1]), match[1]).toBe(true);
      }
    });
  }
});
