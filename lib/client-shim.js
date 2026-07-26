import { internalHosts, registrableDomain, EXT } from "./rewrite.js";
import { options } from "../config.js";

/**
 * Runtime shim injected into every proxied HTML page.
 *
 * Static rewriting only sees the markup as delivered. Anything the page builds
 * at runtime — fetch calls, XHR, links a framework inserts, client-side routing
 * — still points at the real origin. This patches those so navigation stays on
 * the proxy.
 *
 * Defensive throughout: if one patch throws, the rest still apply and the page
 * still loads.
 */
export function buildShim(upstream, basePath) {
  const port = upstream.port ? ":" + upstream.port : "";
  const config = JSON.stringify({
    primary: internalHosts(upstream).map((h) => h + port),
    domain: registrableDomain(upstream.hostname),
    subs: !!options.proxySubdomains,
    ext: EXT,
    base: basePath || "",
    killSW: !!options.disableServiceWorkers,
  });

  return `(function(){try{
var C=${config};
var PRIMARY=C.primary,DOMAIN=C.domain,SUBS=C.subs,EXT=C.ext,BASE=C.base;

function split(u){
  for(var i=0;i<PRIMARY.length;i++){
    var h=PRIMARY[i],p=["https://"+h,"http://"+h,"//"+h];
    for(var j=0;j<p.length;j++)
      if(u.lastIndexOf(p[j],0)===0)return{host:h,rest:u.slice(p[j].length),main:true};
  }
  if(SUBS){
    var m=u.match(/^(?:https?:)?\\/\\/([^\\/?#]+)/);
    if(m){
      var host=m[1],bare=host.replace(/:\\d+$/,"");
      if(bare===DOMAIN||bare.slice(-(DOMAIN.length+1))==="."+DOMAIN)
        return{host:host,rest:u.slice(m[0].length),main:false};
    }
  }
  return null;
}

function fix(u){
  if(typeof u!=="string"||!u)return u;
  var s=split(u);
  if(!s)return u;
  var rest=s.rest||"/";
  if(rest.charAt(0)!=="/")rest="/"+rest;
  if(s.main){
    if(BASE&&rest.lastIndexOf(BASE,0)===0)rest=rest.slice(BASE.length)||"/";
    return rest;
  }
  return EXT+s.host+rest;
}

function patch(o,k,make){try{var f=o[k];if(typeof f==="function")o[k]=make(f);}catch(e){}}

patch(window,"fetch",function(orig){return function(input,init){
  try{
    if(typeof input==="string")input=fix(input);
    else if(input&&typeof input.url==="string"){
      var f=fix(input.url);
      if(f!==input.url)input=new Request(f,input);
    }
  }catch(e){}
  return orig.call(this,input,init);
};});

if(window.XMLHttpRequest&&XMLHttpRequest.prototype)
  patch(XMLHttpRequest.prototype,"open",function(orig){return function(){
    try{if(arguments.length>1)arguments[1]=fix(arguments[1]);}catch(e){}
    return orig.apply(this,arguments);
  };});

if(window.history)["pushState","replaceState"].forEach(function(k){
  patch(history,k,function(orig){return function(s,t,u){
    try{if(u!=null)u=fix(u);}catch(e){}
    return orig.call(this,s,t,u);
  };});
});

patch(window,"open",function(orig){return function(){
  try{if(arguments.length)arguments[0]=fix(arguments[0]);}catch(e){}
  return orig.apply(this,arguments);
};});

if(window.Element&&Element.prototype)
  patch(Element.prototype,"setAttribute",function(orig){return function(n,v){
    try{
      var k=String(n).toLowerCase();
      if(k==="href"||k==="src"||k==="action"||k==="formaction")v=fix(v);
    }catch(e){}
    return orig.call(this,n,v);
  };});

// Links and forms created after load, or by frameworks bypassing setAttribute.
document.addEventListener("click",function(e){
  try{
    var a=e.target&&e.target.closest?e.target.closest("a[href]"):null;
    if(!a)return;
    var h=a.getAttribute("href"),f=fix(h);
    if(f!==h)a.setAttribute("href",f);
  }catch(err){}
},true);

document.addEventListener("submit",function(e){
  try{
    var fm=e.target;
    if(!fm||!fm.getAttribute)return;
    var a=fm.getAttribute("action");
    if(a==null)return;
    var f=fix(a);
    if(f!==a)fm.setAttribute("action",f);
  }catch(err){}
},true);

// A service worker registered against the proxy origin caches proxied
// responses and keeps serving them after changes, which looks exactly like the
// proxy being broken. Easier to keep them out entirely.
if(C.killSW&&navigator.serviceWorker){
  try{
    navigator.serviceWorker.register=function(){return Promise.reject(new Error("disabled by proxy"));};
    navigator.serviceWorker.getRegistrations&&navigator.serviceWorker.getRegistrations()
      .then(function(rs){rs.forEach(function(r){r.unregister();});}).catch(function(){});
  }catch(e){}
}

}catch(e){}})();`;
}
