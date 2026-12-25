/**
 * An avatar's files, from the folder that holds them (docs/avatar.md).
 *
 * What was loaded is kept as it came, compressed, for as long as the page is open: an interface sets
 * its avatar up anew whenever somebody comes back to the page that shows it.
 */
import { readAvatarMeta, type AvatarMeta } from "./avatarFormat";

export interface AvatarFiles {
  meta: AvatarMeta;
  picture: Blob;
  mouth: Blob;
  eyes: Blob;
  /** Every field after the other, row by row: how far away the colour of each place is read, x and y. */
  flows: Float32Array<ArrayBuffer>;
}

/** The files did not come: the server is away, or starts. Nothing is wrong with them as far as anybody knows. */
export class AvatarUnreachable extends Error {}

const loaded = new Map<string, Promise<AvatarFiles | null>>();

/** What becomes of a connection that was not made, or broke while the file came. */
const broken = (name: string) => (error: unknown): never => {
  throw new AvatarUnreachable(`${name}: ${error instanceof Error ? error.message : String(error)}`);
};

async function ask(folder: string, name: string): Promise<Response> {
  const answer = await fetch(folder + encodeURIComponent(name)).catch(broken(name));
  if (answer.status >= 500) throw new AvatarUnreachable(`${name}: the server answers ${answer.status}`);
  return answer;
}

async function load(folder: string): Promise<AvatarFiles | null> {
  const description = await ask(folder, "avatar.json");
  // The core says with an empty answer (204) that this installation has none.
  if (description.status === 404 || description.status === 204) return null;
  if (!description.ok) throw new Error(`avatar.json: the server answers ${description.status}`);
  // A web server answers with the app's page for any address it does not know.
  if (!description.headers.get("content-type")?.includes("json")) throw new Error(`${folder}avatar.json is not there: the server answers with something else`);
  const meta = readAvatarMeta(JSON.parse(await description.text().catch(broken("avatar.json"))));

  const file = async (name: string): Promise<Blob> => {
    const answer = await ask(folder, name);
    if (!answer.ok) throw new Error(`${name}: the server answers ${answer.status}`);
    return answer.blob().catch(broken(name));
  };
  const [picture, mouth, eyes, flows] = await Promise.all([
    file(meta.files.picture),
    file(meta.files.mouth),
    file(meta.files.eyes),
    file(meta.flows.file).then((blob) => blob.arrayBuffer()),
  ]);
  const [columns, rows] = meta.flows.size;
  const bytes = 8 * meta.flows.names.length * rows * columns;
  if (flows.byteLength !== bytes) throw new Error(`${meta.flows.file} has ${flows.byteLength} bytes, not ${bytes}`);
  return { meta, picture, mouth, eyes, flows: new Float32Array(flows) };
}

/**
 * The files in the folder at `address`, which may also name the avatar.json in it; null where there is
 * no avatar. Fails with a sentence that says what is wrong with them, and is asked anew after that.
 */
export function loadAvatar(address: string): Promise<AvatarFiles | null> {
  const folder = address.replace(/(\/avatar\.json|\/)?$/, "/");
  const known = loaded.get(folder);
  if (known) return known;
  const files = load(folder);
  loaded.set(folder, files);
  files.catch(() => loaded.delete(folder));
  return files;
}
