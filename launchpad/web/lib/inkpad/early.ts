// The first questions a page asks of the site's own server, sent by the page itself while its scripts are still on their way:
// the answers are there when the scripts are (lib/client/poll.ts takePre takes each one once, and only a young one).

/** The script that asks them. `{t}` in an address stands for the token in the page's own link (?t=0x...), in small letters as
 *  the terminal writes it; without one that address is left out. */
export const inkEarlyScript = (urls: readonly string[]): string =>
  `(function(){try{var w=window.__pre=window.__pre||{},t=(/[?&]t=(0x[0-9a-fA-F]{40})(?=&|$)/.exec(location.search)||[])[1];${JSON.stringify(urls).replace(/</g, "\\u003c")}.forEach(function(u){` +
  `if(u.indexOf("{t}")>=0){if(!t)return;u=u.replace("{t}",t.toLowerCase())}if(w[u])return;` +
  `var p=fetch(u,{cache:"no-store"}).then(function(r){return r.text().then(function(x){return{ok:r.ok,status:r.status,text:x}})});p.catch(function(){});w[u]={at:Date.now(),p:p}})}catch(e){}})()`;
