/**
 * What to tell the user to try, given what actually failed.
 *
 * The panel used to print one hint for every error: "try lowering the
 * resolution". That is reasonable for an out-of-memory failure and actively
 * misleading for an HTTP 405, which means the request reached something that
 * does not accept that method on that path — no resolution will fix it.
 *
 * Pure: no React, no DOM, no build step needed to test it.
 *
 * Returns plain text rather than JSX on purpose. The first version returned
 * elements, which meant the only way to test it was to bundle the component with
 * Vite — so the suite could not run without `npm install` having been done, and
 * a broken hint went unnoticed in exactly the situation where dependencies were
 * missing. Text is testable with no build step, and `GenerationHint` below is the
 * only thing that has to be trusted to render it.
 *
 * `emphasis` names the phrases worth bolding, so the panel keeps its look
 * without the decision being tangled up with markup. Returns null when there is
 * nothing honest to suggest.
 */
export function generationHint(message) {
  const text = String(message || "");
  const status = text.match(/HTTP (\d{3})/);
  const code = status ? Number(status[1]) : null;

  if (code === 405 || code === 501) {
    return {
      text:
        `This is not a size problem. ${code} means the request reached a server, but not one that ` +
        "serves image endpoints — the image backend is not running on the port the app is using. " +
        "Open Model Manager and start the image backend, then generate again.",
      emphasis: ["not a size problem", String(code), "Model Manager"],
    };
  }
  if (code === 502 || code === 503 || code === 504) {
    return {
      text:
        "The image backend is not answering. Start it from Model Manager, or check the terminal " +
        "for a backend error, then generate again.",
      emphasis: ["Model Manager"],
    };
  }
  if (code === 404) {
    return {
      text:
        "The server has no image endpoint at that address. Restart the backend from Model Manager " +
        "so the app reloads it at the right port.",
      emphasis: ["Model Manager"],
    };
  }
  if (/out of memory|OOM|allocation|CUDA error|failed to allocate/i.test(text)) {
    return {
      text:
        "The backend ran out of memory. Try a smaller size in Image Constraints (e.g. 512x512), " +
        "a lighter model, or close other applications.",
      emphasis: ["Image Constraints", "512x512"],
    };
  }
  if (/invalid|unsupported|not supported|must be/i.test(text)) {
    return {
      text:
        "The backend rejected one of the settings. Check Image Constraints and the quality panel, " +
        "and try a preset the loaded model supports.",
      emphasis: ["Image Constraints"],
    };
  }
  return null;
}

