/**
 * Draws an avatar (avatarFormat.ts) on a canvas, see-through around it. WebGL2, no library.
 *
 * A frame has two passes. The first one lays the state's mouth and eyes into the picture, pixel by
 * pixel at the picture's own size, into a texture; it is drawn again only where they have changed,
 * and not at all while the head alone moves. The second one draws that texture onto the canvas,
 * each place read from where the head's fields lead.
 *
 * Every colour is multiplied by its transparency from the file to the screen: only then may
 * neighbouring pixels be blended without the backdrop's colour coming back at the outline.
 */
import type { AvatarFiles } from "./avatarFiles";
import { degreesOf, placeIn, type AvatarMeta, type AvatarState, type AvatarView, type Box } from "./avatarFormat";

/** One triangle that covers the whole target. */
const EVERYWHERE = `#version 300 es
void main() {
  gl_Position = vec4(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0, 0.0, 1.0);
}`;

// The first row of every texture is the top row of its picture, so row y of this pass is row y of the
// picture. Whole pixels are fetched, no filter is involved: no tile shines into its neighbour.
const FACE = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D picture, mouth, eyes;
uniform ivec4 mouthBox, eyesBox;        // left, top, right, bottom
uniform ivec2 mouthTiles, eyesTiles;    // columns, rows
uniform vec2 mouthPlace, eyesPlace;     // the column and row the state asks for, with a fraction
uniform int plainRow;                   // the row of mouths whose colour is 0
uniform float feather;
out vec4 result;

vec4 change(sampler2D atlas, ivec4 box, ivec2 tiles, vec2 where, int restRow) {
  ivec2 size = box.zw - box.xy, pixel = ivec2(gl_FragCoord.xy) - box.xy;
  if (any(lessThan(pixel, ivec2(0))) || any(greaterThanEqual(pixel, size))) return vec4(0.0);
  ivec2 a = ivec2(where), b = min(a + 1, tiles - 1);
  vec2 share = where - vec2(a);
  vec4 above = mix(texelFetch(atlas, a * size + pixel, 0), texelFetch(atlas, ivec2(b.x, a.y) * size + pixel, 0), share.x);
  vec4 below = mix(texelFetch(atlas, ivec2(a.x, b.y) * size + pixel, 0), texelFetch(atlas, b * size + pixel, 0), share.x);
  vec4 rest = texelFetch(atlas, ivec2(0, restRow) * size + pixel, 0);
  vec2 inside = vec2(pixel) + 0.5;
  vec2 fade = smoothstep(0.0, feather, min(inside, vec2(size) - inside));
  return (mix(above, below, share.y) - rest) * fade.x * fade.y;
}

void main() {
  vec4 face = texelFetch(picture, ivec2(gl_FragCoord.xy), 0);
  face += change(eyes, eyesBox, eyesTiles, eyesPlace, 0);
  face += change(mouth, mouthBox, mouthTiles, mouthPlace, plainRow);
  float solid = clamp(face.a, 0.0, 1.0);
  result = vec4(clamp(face.rgb, 0.0, solid), solid);
}`;

const SCREEN = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler2DArray;
uniform sampler2D face;
uniform sampler2DArray fields;          // a layer per field, a texel per sample
uniform float amount[FIELDS];           // of each field that moves the head
uniform float brows;                    // the amount of the brows' field, and its layer
uniform int browsLayer;
uniform vec4 fieldsBox;
uniform float fieldsStep;
uniform vec2 size, canvas;              // of the picture and of the canvas, in their own pixels
uniform vec4 view;                      // the part of the picture on the canvas: left, top, width, height
uniform float detail;                   // 0 at the picture's size or above, 1 at half of it, 2 at a quarter
out vec4 result;

vec2 field(int layer, vec2 at) {        // four samples, blended here: float textures often have no linear filter
  if (any(lessThan(at, fieldsBox.xy)) || any(greaterThanEqual(at, fieldsBox.zw))) return vec2(0.0);
  vec2 where = (at - fieldsBox.xy) / fieldsStep;
  ivec2 last = textureSize(fields, 0).xy - 1;
  ivec2 a = min(ivec2(where), last), b = min(a + 1, last);
  vec2 share = where - floor(where);
  vec2 above = mix(texelFetch(fields, ivec3(a, layer), 0).xy, texelFetch(fields, ivec3(b.x, a.y, layer), 0).xy, share.x);
  vec2 below = mix(texelFetch(fields, ivec3(a.x, b.y, layer), 0).xy, texelFetch(fields, ivec3(b, layer), 0).xy, share.x);
  return mix(above, below, share.y);
}

void main() {
  // The canvas counts its rows from below. (0, 0) is the middle of the first pixel of the picture.
  vec2 pixel = view.zw / canvas;
  vec2 at = view.xy + vec2(gl_FragCoord.x, canvas.y - gl_FragCoord.y) * pixel - 0.5, from = at;
  for (int k = 0; k < FIELDS; k++) if (amount[k] != 0.0) from += amount[k] * field(k, at);
  if (brows != 0.0) from += brows * field(browsLayer, from);    // the head carries the brows along
  from += 0.5;
  if (detail <= 0.0) {
    result = textureLod(face, from / size, 0.0);
    return;
  }
  // Smaller than the picture: the mean of four places of the next finer level. One place of the level
  // that fits would be a softer picture than the screen can show.
  vec2 aside = 0.25 * pixel;
  float level = max(detail - 1.0, 0.0);
  result = 0.25 * (textureLod(face, (from - aside) / size, level) + textureLod(face, (from + aside) / size, level)
    + textureLod(face, (from + vec2(aside.x, -aside.y)) / size, level) + textureLod(face, (from + vec2(-aside.x, aside.y)) / size, level));
}`;

/** The pictures ready for the graphics card, colours multiplied by their transparency. */
interface Pictures { picture: ImageBitmap; mouth: ImageBitmap; eyes: ImageBitmap }

async function decode(name: string, file: Blob, width: number, height: number): Promise<ImageBitmap> {
  const image = await createImageBitmap(file, { premultiplyAlpha: "premultiply", colorSpaceConversion: "none" }).catch(() => {
    throw new Error(`${name} is no picture this browser can read`);
  });
  if (image.width === width && image.height === height) return image;
  const problem = new Error(`${name} has ${image.width} x ${image.height} pixels, not ${width} x ${height}`);
  image.close();
  throw problem;
}

async function decodeAll({ meta, picture, mouth, eyes }: AvatarFiles): Promise<Pictures> {
  const across = (box: Box) => box[2] - box[0];
  const down = (box: Box) => box[3] - box[1];
  const all = await Promise.allSettled([
    decode(meta.files.picture, picture, ...meta.picture.size),
    decode(meta.files.mouth, mouth, meta.mouth.columns * across(meta.mouth.box), meta.mouth.rows * down(meta.mouth.box)),
    decode(meta.files.eyes, eyes, meta.eyes.columns * across(meta.eyes.box), down(meta.eyes.box)),
  ]);
  const failed = all.find((one) => one.status === "rejected");
  const images = all.flatMap((one) => (one.status === "fulfilled" ? [one.value] : []));
  if (!failed) return { picture: images[0]!, mouth: images[1]!, eyes: images[2]! };
  for (const image of images) image.close();
  throw failed.reason;
}

type Uniforms = Record<string, WebGLUniformLocation | null>;
interface Program { program: WebGLProgram; at: Uniforms }

export class AvatarPlayer {
  private readonly face: Program;
  private readonly screen: Program;
  private readonly target: WebGLFramebuffer;
  /** Where in the grids of mouths and eyes the face was drawn last; null before the first time. */
  private drawn: { open: number; colour: number; closed: number } | null = null;
  private mipmaps = false;

  /**
   * Makes a player, or throws a sentence that says why this browser cannot draw the avatar. Null
   * where the graphics card has just taken the canvas's context back: the canvas is told when it is
   * given again.
   */
  static async create(canvas: HTMLCanvasElement, files: AvatarFiles): Promise<AvatarPlayer | null> {
    // The context comes last: a browser has only a few, and takes the oldest back for one more.
    const pictures = await decodeAll(files);
    const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, powerPreference: "low-power" });
    try {
      if (!gl) throw new Error("This browser offers no WebGL2");
      return new AvatarPlayer(gl, files, pictures);
    } catch (error) {
      // A context that is lost answers every question with nothing, and says that it is lost a task later.
      await new Promise((resolve) => setTimeout(resolve));
      if (gl?.isContextLost()) return null;
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
      throw error;
    } finally {
      for (const image of Object.values(pictures) as ImageBitmap[]) image.close();
    }
  }

  private constructor(private readonly gl: WebGL2RenderingContext, private readonly files: AvatarFiles, pictures: Pictures) {
    const { meta, flows } = files;
    const [width, height] = meta.picture.size;
    const largest = Math.max(...Object.values(pictures).flatMap((image: ImageBitmap) => [image.width, image.height]));
    const limit = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    if (largest > limit) throw new Error(`This device takes textures of ${limit} pixels, the avatar needs ${largest}`);

    [pictures.picture, pictures.mouth, pictures.eyes].forEach((image, unit) => {
      this.texture(unit, gl.TEXTURE_2D, gl.NEAREST);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, image);
    });
    this.texture(3, gl.TEXTURE_2D_ARRAY, gl.NEAREST);
    const [columns, rows] = meta.flows.size;
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RG32F, columns, rows, meta.flows.names.length, 0, gl.RG, gl.FLOAT, flows);

    // The first pass draws into this one.
    const face = this.texture(4, gl.TEXTURE_2D, gl.LINEAR, gl.LINEAR_MIPMAP_LINEAR);
    gl.texStorage2D(gl.TEXTURE_2D, Math.floor(Math.log2(Math.max(width, height))) + 1, gl.RGBA8, width, height);
    this.target = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.target);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, face, 0);

    this.face = this.program(FACE);
    gl.uniform1i(this.face.at["picture"]!, 0);
    gl.uniform1i(this.face.at["mouth"]!, 1);
    gl.uniform1i(this.face.at["eyes"]!, 2);
    gl.uniform4iv(this.face.at["mouthBox"]!, meta.mouth.box);
    gl.uniform4iv(this.face.at["eyesBox"]!, meta.eyes.box);
    gl.uniform2i(this.face.at["mouthTiles"]!, meta.mouth.columns, meta.mouth.rows);
    gl.uniform2i(this.face.at["eyesTiles"]!, meta.eyes.columns, 1);
    gl.uniform1i(this.face.at["plainRow"]!, meta.mouth.colour.indexOf(0));
    gl.uniform1f(this.face.at["feather"]!, meta.feather);
    this.screen = this.program(SCREEN.replaceAll("FIELDS", String(meta.flows.names.length)));
    gl.uniform1i(this.screen.at["fields"]!, 3);
    gl.uniform1i(this.screen.at["face"]!, 4);
    gl.uniform4fv(this.screen.at["fieldsBox"]!, meta.flows.box);
    gl.uniform1f(this.screen.at["fieldsStep"]!, meta.flows.step);
    gl.uniform1i(this.screen.at["browsLayer"]!, meta.flows.names.indexOf("brow"));
    gl.uniform2f(this.screen.at["size"]!, width, height);
    const problem = gl.getError();
    if (problem !== gl.NO_ERROR && !gl.isContextLost()) throw new Error(`The graphics card refused the avatar's pictures (${problem})`);
  }

  get meta(): AvatarMeta {
    return this.files.meta;
  }

  /** Draws one state onto the whole canvas, which shows `view` of the picture. */
  draw(state: AvatarState, view: AvatarView): void {
    const { gl, screen } = this;
    if (gl.isContextLost()) return;
    const { meta } = this;
    const { width, height } = gl.canvas;
    const detail = Math.max(0, Math.log2(view.width / width));
    this.drawFace(state);
    if (detail > 0 && !this.mipmaps) {
      gl.activeTexture(gl.TEXTURE4);
      gl.generateMipmap(gl.TEXTURE_2D);
      this.mipmaps = true;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, width, height);
    gl.useProgram(screen.program);
    gl.uniform2f(screen.at["canvas"]!, width, height);
    gl.uniform4f(screen.at["view"]!, view.left, view.top, view.width, view.height);
    gl.uniform1f(screen.at["detail"]!, detail);
    gl.uniform1fv(screen.at["amount"]!, meta.flows.names.map((name) => degreesOf(name, state)));
    gl.uniform1f(screen.at["brows"]!, state.brow);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** Gives everything back to the graphics card. The canvas draws nothing after this. */
  dispose(): void {
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }

  /** The mouth and the eyes laid into the picture: all of it the first time, then the part that changed. */
  private drawFace(state: AvatarState): void {
    const { gl, face, meta, drawn } = this;
    const next = {
      open: placeIn(state.open, meta.mouth.open),
      colour: placeIn(state.colour, meta.mouth.colour),
      closed: placeIn(state.closed, meta.eyes.closed),
    };
    const parts: Box[] = !drawn ? [[0, 0, ...meta.picture.size]] : [
      ...(next.open !== drawn.open || next.colour !== drawn.colour ? [meta.mouth.box] : []),
      ...(next.closed !== drawn.closed ? [meta.eyes.box] : []),
    ];
    if (parts.length === 0) return;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.target);
    gl.viewport(0, 0, ...meta.picture.size);
    gl.useProgram(face.program);
    gl.uniform2f(face.at["mouthPlace"]!, next.open, next.colour);
    gl.uniform2f(face.at["eyesPlace"]!, next.closed, 0);
    gl.enable(gl.SCISSOR_TEST);
    for (const [left, top, right, bottom] of parts) {
      gl.scissor(left, top, right - left, bottom - top);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.disable(gl.SCISSOR_TEST);
    this.drawn = next;
    this.mipmaps = false;
  }

  /** A new texture. Each one keeps its own unit, so it is bound once and never again. */
  private texture(unit: number, target: number, larger: number, smaller = larger): WebGLTexture {
    const { gl } = this;
    const texture = gl.createTexture()!;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(target, texture);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, larger);
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, smaller);
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  /** A program in use, with the places of its uniforms by their names. */
  private program(source: string): Program {
    const { gl } = this;
    const program = gl.createProgram()!;
    for (const [kind, text] of [[gl.VERTEX_SHADER, EVERYWHERE], [gl.FRAGMENT_SHADER, source]] as const) {
      const shader = gl.createShader(kind)!;
      gl.shaderSource(shader, text);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(shader) || "A shader does not compile");
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(gl.getProgramInfoLog(program) || "The shaders do not fit together");
    gl.useProgram(program);
    const at: Uniforms = {};
    for (let index = 0; index < (gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS) as number); index += 1) {
      const { name } = gl.getActiveUniform(program, index)!;
      at[name.replace("[0]", "")] = gl.getUniformLocation(program, name);
    }
    return { program, at };
  }
}
