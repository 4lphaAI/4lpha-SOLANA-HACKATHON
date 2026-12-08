// The link preview image for social posts and chats (Open Graph; X uses it for the large card).
// The 4lpha marketplace banner (3:1) centred on a 1200 x 630 canvas of the banner's own black, so no platform
// crops the wordmark or the mascot. Rendered once at build time from public/og-banner.jpg.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ImageResponse } from "next/og";

export const alt = "4lpha AI Trading Agent for Phoenix perpetuals on Solana";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default async function OpengraphImage() {
  const banner = `data:image/jpeg;base64,${(await readFile(join(process.cwd(), "public", "og-banner.jpg"))).toString("base64")}`;
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", backgroundColor: "#000000" }}>
        {/* The banner file has a light hairline on its top and bottom rows: trim 3 px from each edge. */}
        <div style={{ width: 1200, height: 394, overflow: "hidden", display: "flex" }}>
          <img src={banner} width={1200} height={400} alt="" style={{ marginTop: -3 }} />
        </div>
      </div>
    ),
    size,
  );
}
