import { planeProxy, manualPath } from '../../../../lib/manual/proxy';
import { webEnv } from '../../../../lib/serverEnv';
import { demoProxy } from '../../../../lib/demo/plane';
export const dynamic = 'force-dynamic';
async function proxy(req: Request, ctx: { params: Promise<{ path: string[] }> }) {
  const segments = (await ctx.params).path;
  // Demo Mode (docs/specs/demo-mode.md): a demo session, or a public read about a demo address, is answered by the demo plane.
  const demo = await demoProxy(req, segments, manualPath);
  if (demo) return demo;
  return planeProxy(req, segments, webEnv('PLANE_URL'));
}
export { proxy as GET, proxy as POST };
