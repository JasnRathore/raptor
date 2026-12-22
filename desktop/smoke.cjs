const fs=require("fs"),path=require("path"),os=require("os"),cp=require("child_process");
const dir=fs.mkdtempSync(path.join(os.tmpdir(),"fc-ui-")),dist=path.join(__dirname,"dist"),assets=path.join(dist,"assets");
fs.cpSync(dist,dir,{recursive:true});
function mock(){let cb;onerror=(m)=>{document.documentElement.dataset.error=String(m)};onunhandledrejection=e=>{document.documentElement.dataset.error=String(e.reason)};
const emit=(e)=>cb({payload:[1,JSON.stringify(e)]});const tick=String.fromCharCode(96);
window.__TAURI__={event:{listen:async(n,f)=>{if(n==="bridge")cb=f;return()=>{}}},core:{invoke:async(c)=>{if(c!=="start")return;setTimeout(()=>{
[{type:"hello",history:[]},{type:"catalog",mode:"edit",model:"m",models:[{id:"m",name:"Claude Sonnet"}],accounts:["default"],account:"default",usagePercent:12,sessionId:"a",commands:[],sessions:[{id:"a",title:"Fix the login bug",updatedAt:new Date().toISOString()},{id:"b",title:"Add dark mode",updatedAt:"2026-01-01"}]},
{type:"idle"},{type:"user",text:"Why does login fail?"},{type:"exec",code:"const x = 1;"},{type:"tool",ok:true,text:"read src/auth.ts",diff:[]},{type:"tool",ok:true,text:"edit src/auth.ts +1 -1",diff:["-old","+new"]},{type:"exec_result",ok:true,output:"done",error:""},
{type:"delta",text:"## Cause\nThe token was **expired**.\n\n- one\n- two\n\n"+tick.repeat(3)+"js\nrefresh();\n"+tick.repeat(3)+"\n\n|a|b|\n|-|-|\n|1|2|"},{type:"textEnd"},
{type:"question",id:1,kind:"approval",context:{command:"npm test",prefix:"npm test"}}].forEach(emit);},50);return "D:\\projects\\demo"}}}}
// The bundle is split into chunks, so load the built page itself with the mock ahead of it.
const file=path.join(dir,"index.html");
const html=fs.readFileSync(file,"utf8").replace(/ crossorigin/g,"").replace(/(src|href)="\/assets\//g,'$1="./assets/').replace("<head>",()=>"<head><script>("+mock+")()</script>");
fs.writeFileSync(file,html);
const edge=[process.env["ProgramFiles(x86)"],process.env.ProgramFiles].map(p=>p+"\\Microsoft\\Edge\\Application\\msedge.exe").find(fs.existsSync);
const url="file:///"+file.replace(/\\/g,"/"),base=["--headless=new","--allow-file-access-from-files","--disable-gpu","--user-data-dir="+path.join(dir,"p"),"--virtual-time-budget=6000","--window-size=1280,800","--blink-settings=preferredColorScheme=0"];
const dom=cp.execFileSync(edge,[...base,"--dump-dom",url],{encoding:"utf8",timeout:60000,maxBuffer:1e8}).replace(/<(script|style)[\s\S]*?<\/\1>/g,"");
console.log("error:",(dom.match(/data-error="([^"]*)"/)||[])[1]||"none");
for(const c of ["Fix the login bug","Why does login fail?","Cause</h2>","<table","Copy","Allow once","read src/auth.ts"])console.log(c,dom.includes(c));
const shot=path.join(os.tmpdir(),"freecode-ui.png");cp.execFileSync(edge,[...base,"--screenshot="+shot,url],{timeout:60000});console.log("shot",shot);
