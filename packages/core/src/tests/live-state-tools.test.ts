import { describe, it, expect } from "vitest";
import { isLiveStateTool } from "../agent/sub-agent.js";

describe("isLiveStateTool (dedup exemption)", () => {
  it("treats browser_* and computer_* tools as live-state (never dedup/cache)", () => {
    for (const name of [
      "browser_navigate",
      "browser_snapshot",
      "browser_click",
      "browser_type",
      "browser_screenshot",
      "browser_wait_for",
      "computer_snapshot",
      "computer_click",
      "computer_type",
      "computer_capture_region",
    ]) {
      expect(isLiveStateTool(name)).toBe(true);
    }
  });

  // A second window screenshot of the user's Blender, after an import, was answered with the
  // first one's file: the scene had changed and the cache said it had not.
  it("treats the desktop Blender's tools and bridged browser tools as live-state", () => {
    for (const name of [
      "mcp__blender__get_screenshot_of_window_as_image",
      "mcp__blender__get_objects_summary",
      "mcp__blender__execute_blender_code",
      "mcp__playwright__browser_snapshot",
      "mcp__playwright__browser_take_screenshot",
    ]) {
      expect(isLiveStateTool(name)).toBe(true);
    }
  });

  it("treats pure read-only / query tools as cacheable (not live-state)", () => {
    for (const name of [
      "read_file",
      "web_search",
      "web_fetch",
      "workspace_search",
      "search_agents",
      "get_site_credentials",
      "site_fill_credentials",
      "mcp__filesystem__read_file",
      "mcp__filesystem__list_directory",
    ]) {
      expect(isLiveStateTool(name)).toBe(false);
    }
  });
});
