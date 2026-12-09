import sharp from 'sharp';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { toolInputs } from '@hongbi/schema';
import type { PyToolsClient } from '@hongbi/grading-core';

export interface ToolContext {
  /** Host resolves only pages belonging to the current document/window. */
  readPage(page: number, signal?: AbortSignal): Promise<Buffer>;
  py: Pick<PyToolsClient, 'equivalence' | 'sympy'> & Partial<Pick<PyToolsClient, 'stepChain'>>;
}
export type ToolResult =
  { type: 'image'; mimeType: 'image/jpeg'; data: string } | { type: 'text'; text: string };
export const descriptions = {
  crop_and_zoom:
    'Read a detail on a student page. bbox is [left,top,right,bottom] in 0–1000 page coordinates.',
  verify_math: 'Compare two mathematical expressions with SymPy.',
  verify_step_chain:
    'Verify an ordered chain of 2–20 student algebraic/equation derivation steps with SymPy. from_index/to_index are zero-based; first_error_index is the 1-based target step of the first non-equivalent transition.',
  run_python_math: 'Evaluate a restricted mathematical Python script in the SymPy sandbox.',
};
export async function executeTool(
  ctx: ToolContext,
  name: string,
  args: unknown,
  signal?: AbortSignal,
): Promise<ToolResult> {
  signal?.throwIfAborted();
  if (name === 'crop_and_zoom') {
    const {
      page,
      bbox: [x, y, r, b],
      scale = 2,
    } = toolInputs.crop_and_zoom.parse(args);
    const full = await ctx.readPage(page, signal);
    const image = sharp(full, { limitInputPixels: 12_000_000 });
    const { width: w, height: h } = await image.metadata();
    const left = Math.floor((x * w) / 1000),
      top = Math.floor((y * h) / 1000);
    const width = Math.ceil((r * w) / 1000) - left,
      height = Math.ceil((b * h) / 1000) - top;
    const data = await image
      .extract({ left, top, width, height })
      .resize({
        width: Math.min(2400, Math.ceil(scale * width)),
        height: Math.min(2400, Math.ceil(scale * height)),
        fit: 'inside',
      })
      .jpeg({ quality: 90 })
      .toBuffer();
    return { type: 'image', mimeType: 'image/jpeg', data: data.toString('base64') };
  }
  if (name === 'verify_math')
    return {
      type: 'text',
      text: JSON.stringify(await ctx.py.equivalence(toolInputs.verify_math.parse(args), signal)),
    };
  if (name === 'verify_step_chain') {
    const parsed = toolInputs.verify_step_chain.parse(args);
    if (!ctx.py.stepChain) {
      return {
        type: 'text',
        text: JSON.stringify({
          all_equivalent: null,
          first_error_index: null,
          transitions: [],
          error: 'stepChain tool is unavailable in this runtime',
        }),
      };
    }
    return {
      type: 'text',
      text: JSON.stringify(await ctx.py.stepChain(parsed, signal)),
    };
  }
  if (name === 'run_python_math')
    return {
      type: 'text',
      text: JSON.stringify(await ctx.py.sympy(toolInputs.run_python_math.parse(args).script, signal)),
    };
  throw new Error('Unknown grading tool');
}
export function createGradingMcp(ctx: ToolContext) {
  const server = new McpServer({ name: 'hongbi-grading', version: '1.0.0' });
  for (const name of Object.keys(toolInputs) as (keyof typeof toolInputs)[]) {
    server.registerTool(
      name,
      { description: descriptions[name], inputSchema: toolInputs[name] },
      async (args: unknown, extra: { signal: AbortSignal }) => ({
        content: [await executeTool(ctx, name, args, extra.signal)],
      }),
    );
  }
  return server;
}
