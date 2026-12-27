"use strict";

// GTProvider writes the active catalog to <html lang>, including when the
// system language changes. Do not infer a second language from navigator.
function language(tag) {
  return /^zh(?:[-_](?:hans(?:[-_]\w+)?|cn|sg))?$/i.test(tag) ? "zh" : "en";
}

module.exports = { language };
