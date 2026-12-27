# Avatar

An avatar is a figure that the browser draws from a few pictures. It blinks, moves its head, shows whether it listens, works or waits for an answer, and its lips form the words that a voice says. No model runs for it.

StarlingAI's own interface has none: there the orb stands for the assistant. The avatar is for [an interface of your own](forking.md#4-add-your-domain-frontend-as-a-web-extension), which can show one in the orb's place. The page **Avatar** of the tutorials (`http://localhost:3002/avatar.html`) shows the one in the state folder of your installation, once there is one.

No avatar comes with this repository. This is about how to use one you have.

## Put it into your interface

```vue
<script setup lang="ts">
import { ref } from "vue";
import AvatarCanvas from "@/components/AvatarCanvas.vue";
import OrbCanvas from "@/components/OrbCanvas.vue";

const state = ref("default"); // your interface sets it: listening, activity, output or waiting
</script>

<template>
  <div class="relative h-96 w-full">
    <AvatarCanvas :ai-state="state" label="AI assistant">
      <OrbCanvas :ai-state="state" />
      <p class="absolute inset-x-0 bottom-2 text-center text-sm">AI assistant</p>
    </AvatarCanvas>
  </div>
</template>
```

It fills its parent, which needs a height for that (a `min-height` is not enough), and draws a square as large as fits, at the foot. What stands inside is shown where there is no avatar, or none that the browser can draw. While the files are on the way the place stays empty for up to three seconds, so that the orb does not flash up before every avatar. After that what stands inside is shown until the avatar has come.

| Prop | What it does |
|------|--------------|
| `ai-state` | What goes on, in the orb's words. `listening`: it tilts its head. `activity` and `output`: it looks down, as at its work. `waiting`: it raises its brows. At any other word it rests. The mouth follows the voice and not this, `speaking` included |
| `label` | What stands at its foot: that this is an AI. People who talk to one have to be told so at the first contact at the latest (EU AI Act, Article 50), and a face makes that easy to forget. That is why this prop is required. The line comes and goes with the avatar, so what you put inside the component has to say it as well, like the `<p>` above. Leave it empty only where your page says it in another place |
| `src` | The address of the folder with the avatar's files. Without it: the avatar of the installation |
| `voice` | What is heard right now, where your interface speaks with a voice of its own |

`@shown` tells with `true` or `false` whether the avatar is in the picture.

### The mouth

Without `voice` the avatar follows what the page says through `src/speech/`. The text tells which sounds its lips have to form, and the voice when:

- With `webAudioSink` each sound of the text is looked for in the voice while it plays. If you call it yourself, say what the clip says: `play(clip, signal, { said: { text, language } })`.
- With `browserVoice`, whose sound no page gets, the lips go by the words the browser tells of. Some voices tell of none, Google's in Chrome for example. The lips keep the usual pace of speech there, and in a long sentence they may be a little ahead of the voice or behind it.

German and English are read by rules of their own, any other language with Latin letters letter by letter. That is rough for a language like French, which writes much that it does not say: with a voice that tells of no word the lips can be a second off at the end of a sentence. For a text in other letters the mouth only opens as far as the voice is loud between 700 and 2000 Hz, where open vowels are. Without the sound it moves at the pace of speech.

An interface that has its own player passes in a function. The avatar asks it with every drawing:

```vue
<AvatarCanvas :ai-state="state" label="AI assistant" :voice="() => (playing ? { text, language: 'en', second: audio.currentTime } : null)" />
```

| It returns | The mouth |
|------------|-----------|
| `null` | is shut: nobody speaks |
| `{ text, language, stream, second }` | forms the words of `text` where they are heard. `stream` is a `SpeechStream` (`src/speech/speechStream.ts`) with the voice, which may still be arriving, and `second` the place in it that is heard. `text` is what it says from its beginning to its end. In German and English numbers, dates, amounts and the usual abbreviations may stand as they are written |
| `{ text, language, second }` | forms the words of `text` at the usual pace of speech, for a voice whose sound the page does not have |
| `{ stream, second }` | opens as far as the voice is loud |
| `"unknown"` | moves at the pace of speech: a voice is heard, and the page knows nothing about it |
| `{ open, colour }` | stands as you say: `open` from 0 to 1, `colour` from round lips (-1) to wide ones (1), 0 where you leave it out. `{ open: 0 }` alone is the same as `null` |

An interface that knows its sentence beforehand can move the rest of the face as well, a nod at a stressed word or a blink in a pause. Beside `open`, give `yaw`, `pitch` and `roll` in degrees (the face to the viewer's right, down, and tilted to the right), `brow` (raised) or `closed` (the eyelids) from 0 to 1. They come on top of what the avatar does by itself, and the head turns by 9 degrees at most, because further round it shows that it is one picture.

## Where its files go

**With a fork**, into its own git: `packages/web/public/avatars/<name>/`, and `src="/avatars/<name>/"` on the component. They are built into the web image and travel with every installation. Everything in that folder is public, so keep licences and consent forms somewhere else.

**For one installation**, into the state folder of its workspace. The gateway hands them out at `/api/avatar/`, and this is where the component looks without `src`:

1. Copy the files into `workspace/.starlingai/avatar/` in the repository. A fork that renamed the state folder in `product.json` takes that name. On Linux the state folder belongs to root once the gateway has run, so make the folder and copy the files with `sudo`. A gateway that you started with `pnpm gateway:dev` looks in `packages/core/workspace/.starlingai/avatar/`.
2. Reload the page. Nothing has to be built or started again, not even when the avatar changes.

Git ignores `.starlingai/`, so this avatar stays with the installation. A fork with another name has to see to that itself ([forking.md](forking.md#1-fork-and-rename)). Where an interface asks for an avatar and there is none, the gateway's log says in which folder it looked.

Every `.json`, `.webp` and `.bin` file in that folder can be read without signing in and by a page on any origin, because an interface shows who speaks before anybody has signed in. Keep licences and consent forms somewhere else.

## What the files have to be

The format is *picture-avatar*, version 1. The tool that makes such files is not part of this repository; this is what the page reads of them. An `avatar.json` with three openings of the mouth by three shapes of the lips:

```json
{
  "format": "picture-avatar",
  "version": 1,
  "picture": { "file": "picture.webp", "size": [1024, 1024] },
  "head": [246, 44, 773, 772],
  "feather": 16,
  "mouth": { "file": "mouth.webp", "box": [341, 391, 691, 732], "columns": 3, "rows": 3, "open": [0, 0.4, 1], "colour": [-1, 0, 1] },
  "eyes": { "file": "eyes.webp", "box": [345, 310, 681, 439], "columns": 3, "closed": [0, 0.5, 1] },
  "flows": {
    "file": "flows.bin", "box": [99, 0, 925, 791], "step": 4, "size": [207, 198],
    "names": ["yaw-", "yaw+", "pitch+", "pitch-", "roll+", "roll-", "brow"]
  }
}
```

A box is `[left, top, right, bottom]` in pixels of the picture; `right` and `bottom` are the first ones outside. File names are plain names in the same folder: the letters a to z, digits, `-`, `_` and dots, beginning with a letter or a digit. The gateway hands out only `.json`, `.webp` and `.bin`, so the pictures are WebP there.

| Key | What it says |
|-----|--------------|
| `picture` | The avatar at rest, and its width and height in pixels. The page shows a square: all of a square picture, else the part round the head and below it |
| `head` | The box of the head, from the top of the hair to the collar |
| `mouth`, `eyes` | `box` is the part of the picture that changes. The file is a grid of `columns` × `rows` tiles without gaps, each as large as the box; the eyes have one row. `open` and `closed` say what the columns show, from 0 (shut lips, open eyes) up to 1. `colour` says it for the rows, from round lips (-1) to wide ones (1), and one row is 0 |
| `feather` | Over how many pixels a mouth or an eye fades into the picture at the edge of its box |
| `flows` | How the picture bends when the head or the brows move: one field for each movement. `names` are the fields in `file`, in their order; all seven are needed. `box` is the part of the picture they cover, `step` the pixels from one sample to the next, `size` the samples across and down: the box divided by `step`, rounded up |
| `cutout` | Optional: the same three pictures without their backdrop, `{ "picture": "cutout.webp", "mouth": "cutout-mouth.webp", "eyes": "cutout-eyes.webp" }`. The page shows these where there are some, and the avatar then stands on the page's own ground. The opaque ones are not read then and need not be there |

- **The pictures.** The page adds to the picture how a tile differs from the one at rest. So the first tile of the eyes, and the first one in the row of mouths whose `colour` is 0, have to show the same as the picture.
- **`flows.bin`** holds 32-bit floating point numbers, little endian: field after field, in a field row after row, and for each sample x and then y. They say how many pixels away the colour of a place is read, per degree of a head that turns the face to the viewer's right (`yaw+`) or left (`yaw-`), lowers it (`pitch+`) or lifts it (`pitch-`), or tilts to the viewer's right (`roll+`) or left (`roll-`), and for brows that are fully raised (`brow`). A face that moves to the right therefore has a negative x. Outside the box nothing moves, so at every edge of the box that lies inside the picture the fields have to run out to 0.

When something is wrong with the files or their address, the browser's console says what it is, and the page shows what stands inside the component. When the server does not answer, the avatar asks again every half minute.

## What it costs

It is drawn about thirty times a second while it moves and not at all in between, nor in a hidden tab or while it is scrolled out of view. The browser needs WebGL2. A viewer who has asked the system for less motion sees mouth and blinks only. The files are a few megabytes, and nothing leaves the browser for the avatar.
