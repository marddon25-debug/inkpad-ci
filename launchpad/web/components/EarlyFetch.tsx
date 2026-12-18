import { withBase } from "@/lib/basePath";

/**
 * Starts a page's first data requests from an inline script in the HTML, while the app's
 * JavaScript is still downloading (about 1 s on a phone); the polling store (lib/client/poll.ts,
 * takePre) picks the answers up instead of fetching again. `paths` are built in the browser from
 * the URL by `build` (a function body given `m`, the pathname match, and `q`, the query string),
 * so one server render serves every token. Only same-origin GETs, nothing that signs or writes.
 */
export function EarlyFetch({ match, build }: { match: string; build: string }) {
  // (withBase("") answers "" - the prefix is what it puts before a path)
  const base = JSON.stringify(withBase("/").replace(/\/$/, ""));
  const js = `(function(){try{var m=location.pathname.match(new RegExp(${JSON.stringify(match)}));if(!m)return;var q=location.search;var b=${base};var list=(function(m,q){${build}})(m,q)||[];var w=window.__pre=window.__pre||{};list.forEach(function(u){u=b+u;if(w[u])return;w[u]={at:Date.now(),p:fetch(u,{cache:"no-store"}).then(function(r){return r.text().then(function(t){return{ok:r.ok,status:r.status,text:t}})})}})}catch(e){}})()`;
  return <script dangerouslySetInnerHTML={{ __html: js }} />;
}
