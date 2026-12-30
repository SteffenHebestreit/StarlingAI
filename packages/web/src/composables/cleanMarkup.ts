import DOMPurify from "dompurify";

/**
 * Markup out of an answer, as the page may take it in. Nothing in it gets at the card that asks for an approval. A `<style>`
 * counts for the whole page: it could hide that card, or lay its button over everything. A popover, or a dialog that a
 * button commands, opens above all else at one click on that button: it could show another command than the one to approve.
 */
export const cleanMarkup = (html: string): string => DOMPurify.sanitize(html, {
  USE_PROFILES: { html: true, svg: true, svgFilters: true },
  FORBID_TAGS: ["style"],
  FORBID_ATTR: ["popover", "commandfor"],
});
