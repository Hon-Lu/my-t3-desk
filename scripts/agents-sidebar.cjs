"use strict";

// Resolve the same selectors as T3's thread switcher, including the local
// watermark fallback for older servers. All names are local to the main chunk.
function bindSidebar(js, one) {
  const [, gt] = one(js,
    /\{routeReveal:[\w$]+\}=[\w$]+,([\w$]+)=[\w$]+\(\),[\w$]+=[\w$]+\(\),(?:.{1,100}?new Set\([\w$]+\).{1,100}?,)?\{(?:environments:[\w$]+,)?projects:[\w$]+,serverConfigs:[\w$]+,projectGroups:/g,
    "sidebar translations");
  const [, status, , visited, woke] = one(js,
    /([\w$]+)\(([\w$]+),([\w$]+)\(\2\.lastVisitedAt,[\w$]+\),([\w$]+)\(\2,\{now:[\w$]+\.now\}\),[\w$]+\)/g,
    "sidebar status");
  const [, visits] = one(js, /([\w$]+)\.getState\(\)\.threadLastVisitedAtById\[/g, "sidebar visits");
  const [, key] = one(js,
    /orderedThreadKeys:[\w$]+\.map\(([\w$]+)\),threadByKey:new Map\(/g,
    "sidebar thread keys");

  // The command palette uses a reference-only gesture. Reuse its sensor
  // and drop handlers without closing the palette or starting row sorting.
  const [, sensor, distance, finish, drop, move] = one(js,
    /return new ([\w$]+)\(\{event:[\w$]+,active:[^,]{1,100},options:\{distance:(\d+),onAttach:\(\)=>\{\},onFinish:([\w$]+),onDrop:[\w$]+=>([\w$]+)\([\w$]+,\[\{\.\.\.[\w$]+,title:[\w$]+\}\]\)\},onStart:.{1,180}?,onMove:[\w$]+=>([\w$]+)\([\w$]+,\{title:[\w$]+,count:1\}\)/g,
    "thread reference drag");
  const bindings = { status, visited, woke, visits, key, sensor, distance, finish, drop, move };
  const code = Object.entries(bindings).map(([name, value]) => name + ":" + value).join(",");
  return { gt, code: "{" + code + "}" };
}

module.exports = { bindSidebar };
