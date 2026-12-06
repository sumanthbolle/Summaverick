/* Homepage entry point. corporate.js initializes itself and keeps the static
 * document as the baseline when JavaScript or optional WebGL is unavailable.
 * The greeting cycles "Hello" through languages and colours; story.js types
 * the short stories under the headline (started by corporate.js on every
 * corporate page). Both rest when motion is reduced. */

import { initCorporateExperience } from "./corporate.js";
import { initGreeting } from "./greeting.js";
import { initGlassmark } from "./glassmark.js";
import { initHeroHeadline } from "./hero-headline.js";

initCorporateExperience();
initGreeting();
// "Meet Summaverick." — the glass wordmark assembles, then alternates with "Super Intelligence".
initHeroHeadline(initGlassmark());
