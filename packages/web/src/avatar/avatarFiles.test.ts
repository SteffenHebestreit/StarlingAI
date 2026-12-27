import { beforeEach, describe, expect, it, vi } from "vitest";
import { avatarMeta } from "./avatar.fixture";

const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
const FLOWS = 8 * 7 * 207 * 198;
const FOLDER = "https://core.example/api/avatar/";
/** What a file is that the connection did not bring to its end. */
const half = () => new ReadableStream({ pull(stream) { stream.enqueue(new Uint8Array(9)); stream.error(new TypeError("network error")); } });

let answers: Record<string, () => Response | Promise<Response>>;
let asked: string[];
let files: typeof import("./avatarFiles");

beforeEach(async () => {
  asked = [];
  answers = {
    "avatar.json": () => json(avatarMeta()),
    "cutout.webp": () => new Response("picture"),
    "cutout-mouth.webp": () => new Response("mouths"),
    "cutout-eyes.webp": () => new Response("eyes"),
    "flows.bin": () => new Response(new ArrayBuffer(FLOWS)),
  };
  vi.stubGlobal("fetch", async (address: string) => {
    asked.push(address);
    return (await answers[address.replace(/.*\//, "")]?.()) ?? new Response("", { status: 404 });
  });
  vi.resetModules();
  files = await import("./avatarFiles");
});

describe("loadAvatar", () => {
  it("fetches the description, the pictures without their backdrop and the fields, once for every folder", async () => {
    const [one, two] = await Promise.all([files.loadAvatar(FOLDER), files.loadAvatar(FOLDER)]);
    expect(two).toBe(one);
    expect(one!.meta.mouth.columns).toBe(3);
    expect(await Promise.all([one!.picture, one!.mouth, one!.eyes].map((blob) => blob.text()))).toEqual(["picture", "mouths", "eyes"]);
    expect(one!.flows).toHaveLength(FLOWS / 4);
    const names = ["avatar.json", "cutout-eyes.webp", "cutout-mouth.webp", "cutout.webp", "flows.bin"];
    expect(asked.sort()).toEqual(names.map((name) => FOLDER + name));
    await files.loadAvatar(FOLDER);
    expect(asked).toHaveLength(5);
    // Compared here: a test runner looks through every number of two such figures that are not the same one.
    expect((await files.loadAvatar("/another/")) === one).toBe(false);
    expect(asked.slice(5).sort()).toEqual(names.map((name) => `/another/${name}`));
  });

  it("takes the folder's address as people write it", async () => {
    await Promise.all(["/a", "/a/", "/a/avatar.json"].map((address) => files.loadAvatar(address)));
    expect(asked).toHaveLength(5);
    expect(asked).toContain("/a/avatar.json");
  });

  it.each([
    ["204", () => new Response(null, { status: 204 })],
    ["404", () => new Response(null, { status: 404 })],
    ["404 and a page that says so", () => new Response("<!doctype html>", { status: 404, headers: { "content-type": "text/html" } })],
  ])("finds none where the server answers %s", async (_, answer) => {
    answers["avatar.json"] = answer;
    expect(await files.loadAvatar(FOLDER)).toBeNull();
    expect(asked).toEqual([`${FOLDER}avatar.json`]);
  });

  it.each([
    ["a description that is none", "avatar.json", () => json({ ...avatarMeta(), version: 9 }), "version 9"],
    ["an address the server answers with the app's page", "avatar.json", () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } }), `${FOLDER}avatar.json is not there`],
    ["a picture for which it does the same", "cutout-eyes.webp", () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } }), `${FOLDER}cutout-eyes.webp is not there`],
    ["a file the server may not read", "avatar.json", () => new Response("", { status: 403 }), "avatar.json: the server answers 403"],
    ["fields that came in part", "flows.bin", () => new Response(new ArrayBuffer(FLOWS - 8)), `flows.bin has ${FLOWS - 8} bytes, not ${FLOWS}`],
    ["a picture that is missing", "cutout-eyes.webp", () => new Response("", { status: 404 }), "cutout-eyes.webp: the server answers 404"],
  ])("says what is wrong with %s, and asks anew the next time", async (_, name, answer, reason) => {
    const works = answers[name]!;
    answers[name] = answer;
    const error = await files.loadAvatar(FOLDER).catch((problem: Error) => problem);
    expect((error as Error).message).toContain(reason);
    expect(error).not.toBeInstanceOf(files.AvatarUnreachable);
    answers[name] = works;
    expect((await files.loadAvatar(FOLDER))!.flows).toHaveLength(FLOWS / 4);
  });

  it.each([
    ["the network fails", "avatar.json", () => { throw new TypeError("Failed to fetch"); }, "avatar.json: Failed to fetch"],
    ["the server in front has no answer from the core", "avatar.json", () => new Response("", { status: 502 }), "avatar.json: the server answers 502"],
    ["the connection is gone after the first file", "cutout-mouth.webp", () => { throw new TypeError("Failed to fetch"); }, "cutout-mouth.webp: Failed to fetch"],
    ["the connection breaks within a file", "flows.bin", () => new Response(half()), "flows.bin: network error"],
    ["the connection breaks within the description", "avatar.json", () => new Response(half(), { headers: { "content-type": "application/json" } }), "avatar.json: network error"],
  ])("tells from that when %s: nothing is wrong with the files", async (_, name, answer, reason) => {
    answers[name] = answer;
    const error = await files.loadAvatar(FOLDER).catch((problem: Error) => problem);
    expect(error).toBeInstanceOf(files.AvatarUnreachable);
    expect((error as Error).message).toBe(reason);
  });
});
