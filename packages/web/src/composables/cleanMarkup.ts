import DOMPurify from "dompurify";

/**
 * Markup out of an answer, as the page may take it in. Nothing in it gets at the card that asks for an approval. A `<style>`
 * counts for the whole page: it could hide that card, or lay its button over everything. A popover, or a dialog that a
 * button commands, opens above all else at one click on that button: it could show another command than the one to approve.
 * Nor does it bring a form: that would send what is typed into it wherever it says, and take the page there.
 */
export const cleanMarkup = (html: string): string => DOMPurify.sanitize(html, {
  USE_PROFILES: { html: true, svg: true, svgFilters: true },
  FORBID_TAGS: ["style", "form"],
  FORBID_ATTR: ["popover", "commandfor"],
});

/**
 * A drawing by itself, with the `<style>` it brings: for an image, where that counts for the drawing alone and where nothing is
 * loaded or run. It has to be clean for that as well: a prefix nobody declared is passed over by a page, but no image is made of it.
 */
export const cleanDrawing = (svg: string): SVGElement | null => DOMPurify.sanitize(svg, {
  USE_PROFILES: { svg: true, svgFilters: true },
  ADD_TAGS: ["use", "animate"],
  RETURN_DOM_FRAGMENT: true,
})?.querySelector("svg") ?? null;
