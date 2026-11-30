/**
 * Whether the Blender on the user's computer is drawing its window, asked before a screenshot of it.
 *
 * The Blender MCP server's screenshot reads what the window last drew (bpy.ops.screen.screenshot).
 * A minimized Blender draws nothing: its screenshot was one flat colour on one day and, once the
 * window had been up in between, the last picture it drew, a scene without the model the agent had
 * just imported, which the agent then explained as a view not yet turned towards the model.
 *
 * So before a window or area screenshot a draw handler is put on every kind of editor the window
 * shows, every area is asked to redraw, and a moment later the handler is asked whether it ran.
 * When it did, the window is up and has drawn what the last call changed, and the screenshot is
 * taken. When it did not, the screenshot is not taken and the answer says why. When the check
 * itself fails (an older add-on, an error), the screenshot is taken as before.
 */

/** The MCP server's tools that read the window's pixels. */
export const BLENDER_PIXEL_TOOLS = /^get_screenshot_of_(?:window|area)_as_image$/;

const KEY = "starlingai_drawn_check";

/** Puts the draw handlers on and asks every area to redraw. Fixed code; nothing in the scene changes. */
export const ARM_DRAWN_CHECK = [
  "import bpy, time",
  "ns = bpy.app.driver_namespace",
  `old = ns.pop(${JSON.stringify(KEY)}, None)`,
  "if old:",
  "    for cls, handle in old['handles']:",
  "        try: cls.draw_handler_remove(handle, 'WINDOW')",
  "        except Exception: pass",
  "state = {'armed_at': time.time(), 'drawn_at': 0.0, 'handles': []}",
  // The handler gets its state as an argument and imports what it needs: it runs later, from
  // Blender's draw loop, and must not depend on the namespace this code was run in.
  "def drawn(s):",
  "    import time",
  "    s['drawn_at'] = time.time()",
  "kinds = set()",
  "for window in bpy.context.window_manager.windows:",
  "    for area in window.screen.areas:",
  "        kinds.add(type(area.spaces.active))",
  "        area.tag_redraw()",
  "for cls in kinds:",
  "    try: state['handles'].append((cls, cls.draw_handler_add(drawn, (state,), 'WINDOW', 'POST_PIXEL')))",
  "    except Exception: pass",
  `ns[${JSON.stringify(KEY)}] = state`,
  "result = {'armed': len(state['handles'])}",
].join("\n");

/** Asks whether a handler ran since arming, and takes the handlers off again. */
export const READ_DRAWN_CHECK = [
  "import bpy",
  `state = bpy.app.driver_namespace.pop(${JSON.stringify(KEY)}, None)`,
  "if state:",
  "    for cls, handle in state['handles']:",
  "        try: cls.draw_handler_remove(handle, 'WINDOW')",
  "        except Exception: pass",
  "result = {'drawn': bool(state) and state['drawn_at'] > state['armed_at']}",
].join("\n");

export const BLENDER_NOT_DRAWING =
  "No screenshot taken: Blender's window is not drawing, as when it is minimized, so the picture would be"
  + " an old one or empty. Ask the user to bring the Blender window up, then take it again.";

/** How long Blender gets to draw after the redraw was asked for. */
const DRAW_WAIT_MS = 600;

/**
 * True when the window drew after the redraw was asked for, false when it did not, undefined when
 * the check could not tell. `runCode` runs fixed code in the user's Blender and returns its answer text.
 */
export async function blenderWindowDraws(
  runCode: (code: string) => Promise<string>,
  waitMs = DRAW_WAIT_MS,
): Promise<boolean | undefined> {
  try {
    const armed = await runCode(ARM_DRAWN_CHECK);
    if (!/"armed":\s*[1-9]/.test(armed)) return undefined;
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    const answer = await runCode(READ_DRAWN_CHECK);
    const drawn = /"drawn":\s*(true|false)/.exec(answer)?.[1];
    return drawn === undefined ? undefined : drawn === "true";
  } catch {
    return undefined;
  }
}
