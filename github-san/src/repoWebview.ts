import { buildRepoTree, RepoDirNode } from './repoStatusSupport';

/** Escape text for interpolation into HTML. */
export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export interface RepoRow {
  readonly kind: 'ws' | 'dir' | 'repo';
  readonly fsPath: string;
  readonly parent: string | null;
  readonly label: string;
  readonly depth: number;
  readonly repoCount: number;
  readonly summary: string;
  readonly tooltip: string;
  readonly dot: '' | 'dirty' | 'clean' | 'behind' | 'diverged';
  readonly inScope: boolean;
  readonly hasChildren: boolean;
}

/** Plain-text tooltip for a repository row. */
export function repoTooltipText(repoRoot: string, summary: string): string {
  return `${repoRoot}\n${summary}`;
}

/** Flatten workspace repo trees into depth-ordered rows for the webview. */
export function flattenRepoTrees(
  roots: string[],
  trees: Map<string, RepoDirNode>,
  summaries: Map<string, { summary: string; tooltip: string; dot: RepoRow['dot'] }>,
  scope: string | null,
): RepoRow[] {
  const rows: RepoRow[] = [];
  const pushRepo = (fullPath: string, name: string, depth: number, parent: string | null, repoRoot: string, hasChildren: boolean): void => {
    const meta = summaries.get(repoRoot);
    rows.push({
      kind: 'repo',
      fsPath: fullPath,
      parent,
      label: name,
      depth,
      repoCount: 1,
      summary: meta?.summary ?? '',
      tooltip: meta?.tooltip ?? fullPath,
      dot: meta?.dot ?? '',
      inScope: scope === fullPath,
      hasChildren,
    });
  };
  for (const root of roots) {
    const tree = trees.get(root);
    if (!tree) {
      continue;
    }
    const showWs = roots.length > 1;
    if (showWs) {
      rows.push({
        kind: 'ws',
        fsPath: root,
        parent: null,
        label: tree.name,
        depth: 0,
        repoCount: tree.repoCount,
        summary: `${tree.repoCount} repo(s)`,
        tooltip: root,
        dot: '',
        inScope: scope === root,
        hasChildren: tree.children.length > 0,
      });
    }
    const baseDepth = showWs ? 1 : 0;
    const walk = (node: RepoDirNode, depth: number, parent: string | null): void => {
      for (const child of node.children) {
        if (child.repoRoot) {
          pushRepo(child.fullPath, child.name, depth, parent, child.repoRoot, child.children.length > 0);
        } else {
          rows.push({
            kind: 'dir',
            fsPath: child.fullPath,
            parent,
            label: child.name,
            depth,
            repoCount: child.repoCount,
            summary: `${child.repoCount} repo(s)`,
            tooltip: child.fullPath,
            dot: '',
            inScope: scope === child.fullPath,
            hasChildren: child.children.length > 0,
          });
        }
        walk(child, depth + 1, child.fullPath);
      }
    };
    if (tree.repoRoot && tree.children.length === 0) {
      pushRepo(tree.fullPath, tree.name, baseDepth, showWs ? root : null, tree.repoRoot, false);
    } else {
      if (tree.repoRoot) {
        pushRepo(tree.fullPath, tree.name, baseDepth, showWs ? root : null, tree.repoRoot, tree.children.length > 0);
      }
      walk(tree, tree.repoRoot ? baseDepth + 1 : baseDepth, tree.repoRoot ? tree.fullPath : showWs ? root : null);
    }
  }
  return rows;
}

export const SHARED_CSS = `
body { padding: 0 8px 16px; color: var(--vscode-foreground); font-family: var(--vscode-font-family); font-size: 13px; }
input[type=text], textarea { width: 100%; box-sizing: border-box; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, transparent); border-radius: 3px; font-family: inherit; font-size: 13px; padding: 5px 7px; }
input[type=text]:focus, textarea:focus { outline: none; border-color: var(--vscode-focusBorder); }
textarea { resize: vertical; min-height: 52px; line-height: 1.4; }
.row { display: flex; align-items: center; gap: 5px; padding: 2px 4px; border-radius: 4px; cursor: pointer; white-space: nowrap; }
.row:hover { background: var(--vscode-list-hoverBackground); }
.row.selected { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
.row.selected .meta,
.row.selected .chev,
.row.selected .inscope,
.row.selected .ibtn { color: var(--vscode-list-activeSelectionForeground); }
.row .chev { width: 14px; flex: 0 0 auto; color: var(--vscode-descriptionForeground); }
.row .lbl { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; }
.row .meta { flex: 0 0 auto; color: var(--vscode-descriptionForeground); font-size: 12px; overflow: hidden; text-overflow: ellipsis; }
.row .acts { flex: 0 0 auto; display: none; gap: 2px; }
.row:hover .acts { display: inline-flex; }
.ibtn { background: none; border: none; color: var(--vscode-descriptionForeground); cursor: pointer; font-size: 13px; padding: 1px 4px; border-radius: 3px; }
.ibtn:hover { background: var(--vscode-toolbar-hoverBackground); color: var(--vscode-foreground); }
.dot { flex: 0 0 auto; width: 8px; height: 8px; border-radius: 50%; }
.dot.dirty { background: var(--vscode-testing-iconQueued, #cca700); }
.dot.clean { background: var(--vscode-testing-iconPassed, #73c991); }
.dot.behind { background: var(--vscode-textLink-foreground); }
.dot.diverged { background: var(--vscode-testing-iconFailed, #f14c4c); }
.bar { display: flex; gap: 6px; margin: 8px 0; }
.bar button { flex: 1 1 auto; background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; border-radius: 3px; padding: 5px 8px; cursor: pointer; font-size: 13px; }
.bar button:hover { background: var(--vscode-button-hoverBackground); }
.bar button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
.bar button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
.ctx { position: fixed; z-index: 50; background: var(--vscode-menu-background); border: 1px solid var(--vscode-menu-border, var(--vscode-widget-border)); border-radius: 5px; box-shadow: 0 4px 14px rgba(0,0,0,.35); padding: 3px; min-width: 200px; }
.ctx button { display: block; width: 100%; text-align: left; background: none; border: none; color: var(--vscode-menu-foreground); padding: 5px 10px; border-radius: 3px; cursor: pointer; font-size: 13px; }
.ctx button:hover { background: var(--vscode-menu-selectionBackground); color: var(--vscode-menu-selectionForeground); }
.file { font-family: var(--vscode-editor-font-family); }
.inscope { color: var(--vscode-textLink-foreground); font-size: 11px; }
`;

const WHEEL_ZOOM_JS = '(function(){let Z=1;function apply(n){Z=Math.min(3,Math.max(0.5,Math.round(n*10)/10));if(document.documentElement&&document.documentElement.style){document.documentElement.style.zoom=String(Z);}}window.addEventListener("wheel",ev=>{if(!ev||!(ev.ctrlKey||ev.metaKey)||!ev.deltaY)return;if(typeof ev.preventDefault==="function")ev.preventDefault();apply(Z+(ev.deltaY<0?0.1:-0.1));},{passive:false,capture:true});window.addEventListener("keydown",ev=>{if(ev&&(ev.ctrlKey||ev.metaKey)&&!ev.altKey&&!ev.shiftKey&&ev.key==="0"){if(typeof ev.preventDefault==="function")ev.preventDefault();apply(1);}},{capture:true});})();';

function pageShell(nonce: string, cspSource: string, body: string, script: string): string {
  return '<!DOCTYPE html><html><head><meta charset="utf-8">'
    + `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">`
    + `<style>${SHARED_CSS}</style></head><body>${body}`
    + `<script nonce="${nonce}">${WHEEL_ZOOM_JS}${script}</script></body></html>`;
}

const RUN_CMD = "function runCmd(c,a){vscode.postMessage({cmd:\"runCommand\",command:c,args:a||[]});}";

export function repoViewHtml(nonce: string, cspSource: string): string {
  const body = '<input id="q" type="text" placeholder="Filter repositories…" autocomplete="off" spellcheck="false" style="margin-top:8px;">'
    + '<div id="rows" style="margin-top:4px;"></div><div id="ctx" class="ctx" style="display:none;"></div>';
  const script = 'const vscode=acquireVsCodeApi();'
    + 'let ROWS=[];let SCOPE=null;let FILTER="";let COLLAPSED=new Set((vscode.getState()||{}).collapsed||[]);'
    + 'function save(){vscode.setState({collapsed:[...COLLAPSED]});}'
    + 'function esc(s){return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");}'
    + 'function hideCtx(){document.getElementById("ctx").style.display="none";}'
    + 'function showCtx(x,y,items){const c=document.getElementById("ctx");c.innerHTML=items.map((t,i)=>"<button data-i=\\""+i+"\\">"+esc(t[0])+"</button>").join("");c.style.display="block";c.style.left=Math.min(x,window.innerWidth-220)+"px";c.style.top=Math.min(y,window.innerHeight-items.length*30-10)+"px";c.querySelectorAll("button").forEach(b=>{b.addEventListener("click",()=>{hideCtx();items[Number(b.getAttribute("data-i"))][1]();});});}'
    + 'function match(r){if(!FILTER)return true;const q=FILTER.toLowerCase();return (r.label+" "+r.fsPath+" "+r.summary).toLowerCase().includes(q);}'
    + 'function render(){'
    + 'const box=document.getElementById("rows");'
    + 'const vis=ROWS.filter(match);'
    + 'const hiddenAnc=new Set();'
    + 'let html="";'
    + 'for(const r of vis){'
    + 'if(hiddenAnc.has(r.parent)){hiddenAnc.add(r.fsPath);continue;}'
    + 'const kids=ROWS.some(x=>x.parent===r.fsPath);'
    + 'const shut=kids&&COLLAPSED.has(r.fsPath);'
    + 'if(shut){hiddenAnc.add(r.fsPath);}'
    + 'const pad=r.depth*12+4;'
    + 'const dot=r.kind==="repo"?("<span class=\\"dot "+r.dot+"\\"></span>"):"";'
    + 'const chev=kids?("<span class=\\"chev\\">"+(shut?"▸":"▾")+"</span>"):"<span class=\\"chev\\"></span>";'
    + 'const scope=r.inScope?" <span class=\\"inscope\\">● in scope</span>":"";'
    + 'let acts="";'
    + 'if(r.kind==="repo"){acts="<span class=\\"acts\\"><button class=\\"ibtn\\" data-act=\\"sync\\" title=\\"Sync (pull, then push)\\">⟳</button><button class=\\"ibtn\\" data-act=\\"pull\\" title=\\"Pull\\">⤓</button><button class=\\"ibtn\\" data-act=\\"push\\" title=\\"Push\\">⤒</button><button class=\\"ibtn\\" data-act=\\"scope\\" title=\\"Show changes under here\\">⌕</button></span>";}'
    + 'else if(r.kind==="dir"||r.kind==="ws"){acts="<span class=\\"acts\\"><button class=\\"ibtn\\" data-act=\\"scope\\" title=\\"Show changes under here\\">⌕</button></span>";}'
    + 'html+="<div class=\\"row"+(r.inScope?" selected":"")+"\\" style=\\"padding-left:"+pad+"px\\" data-fs=\\""+esc(r.fsPath)+"\\" data-kind=\\""+r.kind+"\\" title=\\""+esc(r.tooltip||r.fsPath)+"\\">"+chev+dot+"<span class=\\"lbl\\">"+esc(r.label)+"</span><span class=\\"meta\\">"+esc(r.summary||"")+"</span>"+scope+acts+"</div>";'
    + '}'
    + 'box.innerHTML=html||"<div style=\\"color:var(--vscode-descriptionForeground);padding:8px;\\">No matching repositories.</div>";'
    + '}'
    + 'document.getElementById("rows").addEventListener("click",ev=>{'
    + 'const btn=ev.target.closest("[data-act]");'
    + 'const row=ev.target.closest("[data-fs]");'
    + 'if(btn&&row){ev.stopPropagation();const fs=row.getAttribute("data-fs");const act=btn.getAttribute("data-act");'
    + 'if(act==="scope"){runCmd("githubSan.setRepoScope",[{fsPath:fs}]);}'
    + 'else if(act==="sync"){runCmd("githubSan.syncRepo",[{repoRoot:fs}]);}'
    + 'else if(act==="pull"){runCmd("githubSan.pullRepo",[{repoRoot:fs}]);}'
    + 'else if(act==="push"){runCmd("githubSan.pushRepo",[{repoRoot:fs}]);}'
    + 'return;}'
    + 'if(row){const fs=row.getAttribute("data-fs");const kind=row.getAttribute("data-kind");'
    + 'const kids=ROWS.some(x=>x.parent===fs);'
    + 'if(kind!=="repo"&&kids){if(COLLAPSED.has(fs)){COLLAPSED.delete(fs);}else{COLLAPSED.add(fs);}save();render();}'
    + 'runCmd("githubSan.setRepoScope",[{fsPath:fs}]);'
    + '}});'
    + 'document.getElementById("rows").addEventListener("contextmenu",ev=>{'
    + 'const row=ev.target.closest("[data-fs]");'
    + 'if(!row)return;'
    + 'ev.preventDefault();'
    + 'const fs=row.getAttribute("data-fs");const kind=row.getAttribute("data-kind");'
    + 'if(kind==="repo"){'
    + 'showCtx(ev.clientX,ev.clientY,['
    + '["Pull",()=>runCmd("githubSan.pullRepo",[{repoRoot:fs}])],'
    + '["Push",()=>runCmd("githubSan.pushRepo",[{repoRoot:fs}])],'
    + '["Sync (Pull, then Push)",()=>runCmd("githubSan.syncRepo",[{repoRoot:fs}])],'
    + '["Show Changes Under Here",()=>runCmd("githubSan.setRepoScope",[{fsPath:fs}])],'
    + '["Open on GitHub",()=>runCmd("githubSan.openInBrowser",[{scheme:"file",fsPath:fs}])],'
    + '["Copy Path",()=>runCmd("githubSan.copyPath",[{scheme:"file",fsPath:fs}])]'
    + ']);'
    + '}else{'
    + 'showCtx(ev.clientX,ev.clientY,['
    + '["Pull All Under Here",()=>runCmd("githubSan.pullRepo",[{fsPath:fs}])],'
    + '["Push All Under Here",()=>runCmd("githubSan.pushRepo",[{fsPath:fs}])],'
    + '["Sync All Under Here",()=>runCmd("githubSan.syncRepo",[{fsPath:fs}])],'
    + '["Show Changes Under Here",()=>runCmd("githubSan.setRepoScope",[{fsPath:fs}])],'
    + '["Copy Path",()=>runCmd("githubSan.copyPath",[{scheme:"file",fsPath:fs}])]'
    + ']);'
    + '}'
    + '});'
    + 'document.addEventListener("click",ev=>{if(!ev.target.closest("#ctx"))hideCtx();});'
    + 'document.addEventListener("keydown",ev=>{if(ev.key==="Escape")hideCtx();});'
    + 'const q=document.getElementById("q");'
    + 'q.addEventListener("input",()=>{FILTER=q.value.trim();render();});'
    + 'q.addEventListener("keydown",ev=>{'
    + 'if(ev.key==="Enter"){const first=ROWS.find(r=>r.kind==="repo"&&match(r));if(first){runCmd("githubSan.setRepoScope",[{fsPath:first.fsPath}]);}}'
    + 'else if(ev.key==="Escape"){q.value="";FILTER="";render();}'
    + '});'
    + 'window.addEventListener("message",ev=>{const m=ev.data||{};'
    + 'if(m.cmd==="data"){ROWS=m.rows||[];SCOPE=m.scope||null;render();}'
    + 'else if(m.cmd==="focusFilter"){q.focus();q.select();}'
    + 'else if(m.cmd==="collapseAll"){for(const r of ROWS){if(ROWS.some(x=>x.parent===r.fsPath)){COLLAPSED.add(r.fsPath);}}save();render();}'
    + 'else if(m.cmd==="expandAll"){COLLAPSED.clear();save();render();}'
    + '});'
    + RUN_CMD;
  return pageShell(nonce, cspSource, body, script);
}

export function changesViewHtml(nonce: string, cspSource: string): string {
  const body = '<textarea id="msg" rows="2" placeholder="Commit message" spellcheck="false"></textarea>'
    + '<div class="bar"><button id="bCommit">Commit</button><button id="bPush" class="secondary">Commit &amp; Push</button><button id="bReset" class="secondary" title="Reset to suggested message">Reset</button></div>'
    + '<div id="scopeLine" style="color:var(--vscode-descriptionForeground);font-size:12px;margin-bottom:4px;"></div>'
    + '<div id="rows"></div><div id="ctx" class="ctx" style="display:none;"></div>';
  const script = 'const vscode=acquireVsCodeApi();'
    + 'let DATA={repos:[],scopeLabel:"",suggestion:""};let COLLAPSED=new Set((vscode.getState()||{}).collapsed||[]);let LASTSUG="";'
    + 'function save(){vscode.setState({collapsed:[...COLLAPSED]});}'
    + 'function esc(s){return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");}'
    + RUN_CMD
    + 'const ta=document.getElementById("msg");'
    + 'ta.addEventListener("input",()=>{vscode.postMessage({cmd:"message",value:ta.value});});'
    + 'document.getElementById("bCommit").addEventListener("click",()=>{vscode.postMessage({cmd:"commit",push:false,message:ta.value});});'
    + 'document.getElementById("bPush").addEventListener("click",()=>{vscode.postMessage({cmd:"commit",push:true,message:ta.value});});'
    + 'document.getElementById("bReset").addEventListener("click",()=>{ta.value=LASTSUG;vscode.postMessage({cmd:"message",value:ta.value});});'
    + 'function applySuggestion(s){LASTSUG=s;if(ta.value.trim()===""||ta.value===LASTSUG){ta.value=s;vscode.postMessage({cmd:"message",value:ta.value});}}'
    + 'function repoRows(r){'
    + 'let h="";'
    + 'const files={};'
    + 'for(const f of r.files){const parts=f.path.split("/");let d=files;for(let i=0;i<parts.length-1;i++){d[parts[i]]=d[parts[i]]||{};d=d[parts[i]];}d[parts[parts.length-1]]=f;}'
    + 'function walk(d,rel,depth){'
    + 'const names=Object.keys(d).sort();'
    + 'for(const n of names){'
    + 'const v=d[n];const p=rel?rel+"/"+n:n;'
    + 'if(v&&v.path){'
    + 'h+="<div class=\\"row file\\" style=\\"padding-left:"+(depth*12+4)+"px\\" data-repo=\\""+esc(r.repoRoot)+"\\" data-path=\\""+esc(v.path)+"\\" data-letter=\\""+esc(v.letter)+"\\" title=\\""+esc(v.path)+" — "+esc(v.statusWord||v.letter)+"\\"><span class=\\"dot "+((v.letter==="A"||v.letter==="?")?"clean":(v.letter==="D"?"diverged":"dirty"))+"\\"></span><span class=\\"lbl\\">"+esc(n)+"</span><span class=\\"meta\\">"+esc(v.letter)+"</span></div>";'
    + '}else{'
    + 'const key=r.repoRoot+"::"+p;const shut=COLLAPSED.has(key);'
    + 'h+="<div class=\\"row\\" style=\\"padding-left:"+(depth*12+4)+"px\\" data-coll=\\""+esc(key)+"\\" data-repo=\\""+esc(r.repoRoot)+"\\" data-dir=\\""+esc(p)+"\\" title=\\""+esc(p)+"\\"><span class=\\"chev\\">"+(shut?"▸":"▾")+"</span><span class=\\"lbl\\">"+esc(n)+"</span></div>";'
    + 'if(!shut){walk(v,p,depth+1);}'
    + '}}}'
    + 'walk(files,"",1);'
    + 'for(const g of [{d:"ahead",t:"Outgoing",total:r.aheadTotal},{d:"behind",t:"Incoming",total:r.behindTotal}]){'
    + 'const list=g.d==="ahead"?r.ahead:r.behind;if(!list||!list.length)continue;'
    + 'const total=(g.total||0)>list.length?g.total:list.length;'
    + 'const key=r.repoRoot+"::"+g.d;const shut=COLLAPSED.has(key);'
    + 'h+="<div class=\\"row\\" style=\\"padding-left:16px\\" data-coll=\\""+esc(key)+"\\"><span class=\\"chev\\">"+(shut?"▸":"▾")+"</span><span class=\\"lbl\\">"+g.t+" — "+list.length+(total>list.length?" of "+total:"")+" to "+(g.d==="ahead"?"push":"pull")+"</span></div>";'
    + 'if(!shut){for(const c of list){h+="<div class=\\"row file\\" style=\\"padding-left:28px\\" data-repo=\\""+esc(r.repoRoot)+"\\" data-hash=\\""+esc(c.hash)+"\\" data-shorthash=\\""+esc(c.shortHash)+"\\" data-subject=\\""+esc(c.subject)+"\\" data-author=\\""+esc(c.author||"")+"\\" data-date=\\""+esc(c.date||"")+"\\" title=\\""+esc(c.subject)+"\\"><span class=\\"lbl\\">"+esc(c.shortHash+" "+c.subject)+"</span><span class=\\"meta\\">"+esc((c.author||"")+" • "+(c.date||""))+"</span></div>";}}}'
    + 'return h;}'
    + 'function render(){'
    + 'document.getElementById("scopeLine").textContent=DATA.scopeLabel||"";'
    + 'const box=document.getElementById("rows");'
    + 'if(!DATA.repos.length){box.innerHTML="<div style=\\"color:var(--vscode-descriptionForeground);padding:8px;\\">"+esc(DATA.emptyText||"Working tree is clean.")+"</div>";applySuggestion(DATA.suggestion||"");return;}'
    + 'let h="";'
    + 'for(const r of DATA.repos){'
    + 'const key="repo::"+r.repoRoot;const shut=COLLAPSED.has(key);'
    + 'h+="<div class=\\"row\\" data-coll=\\""+esc(key)+"\\"><span class=\\"chev\\">"+(shut?"▸":"▾")+"</span><span class=\\"lbl\\"><b>"+esc(r.label)+"</b></span><span class=\\"meta\\">"+esc(r.summary||"")+"</span></div>";'
    + 'if(!shut){h+=repoRows(r);}'
    + '}'
    + 'box.innerHTML=h;'
    + 'applySuggestion(DATA.suggestion||"");'
    + '}'
    + 'function hideCtx(){document.getElementById("ctx").style.display="none";}'
    + 'function showCtx(x,y,items){const c=document.getElementById("ctx");c.innerHTML=items.map((t,i)=>"<button data-i=\\""+i+"\\">"+esc(t[0])+"</button>").join("");c.style.display="block";c.style.left=Math.min(x,window.innerWidth-220)+"px";c.style.top=Math.min(y,window.innerHeight-items.length*30-10)+"px";c.querySelectorAll("button").forEach(b=>{b.addEventListener("click",()=>{hideCtx();items[Number(b.getAttribute("data-i"))][1]();});});}'
    + 'document.getElementById("rows").addEventListener("click",ev=>{'
    + 'const col=ev.target.closest("[data-coll]");'
    + 'if(col){const k=col.getAttribute("data-coll");if(COLLAPSED.has(k)){COLLAPSED.delete(k);}else{COLLAPSED.add(k);}save();render();return;}'
    + 'const f=ev.target.closest("[data-path]");'
    + 'if(f){runCmd("githubSan.openRepoChange",[{repoRoot:f.getAttribute("data-repo"),relPath:f.getAttribute("data-path")}]);return;}'
    + 'const c=ev.target.closest("[data-hash]");'
    + 'if(c){runCmd("githubSan.showCommitPatch",[{kind:"commit",repoRoot:c.getAttribute("data-repo"),hash:c.getAttribute("data-hash"),shortHash:c.getAttribute("data-shorthash"),subject:c.getAttribute("data-subject"),author:c.getAttribute("data-author"),date:c.getAttribute("data-date")}]);return;}'
    + '});'
    + 'document.getElementById("rows").addEventListener("contextmenu",ev=>{'
    + 'ev.preventDefault();'
    + 'const f=ev.target.closest("[data-path]");'
    + 'if(f){const repo=f.getAttribute("data-repo"),p=f.getAttribute("data-path");'
    + 'showCtx(ev.clientX,ev.clientY,['
    + '["Open Diff",["githubSan.openRepoChange",[{repoRoot:repo,relPath:p}]]],'
    + '["Jump to Source",["githubSan.jumpToSource",[{repoRoot:repo,relPath:p}]]],'
    + '["Diff with diff_san",["githubSan.diffWithDiffSan",[{scheme:"file",fsPath:repo+"/"+p}]]],'
    + '["Copy Path",["githubSan.copyPath",[{scheme:"file",fsPath:repo+"/"+p}]]],'
    + '["Open on GitHub",["githubSan.openInBrowser",[{scheme:"file",fsPath:repo+"/"+p}]]] ]'
    + '.map(x=>[x[0],()=>runCmd(x[1][0],x[1][1])]));return;}'
    + 'const d=ev.target.closest("[data-dir]");'
    + 'if(d){const repo=d.getAttribute("data-repo"),p=d.getAttribute("data-dir");'
    + 'showCtx(ev.clientX,ev.clientY,['
    + '["Jump to Source",()=>runCmd("githubSan.jumpToSource",[{repoRoot:repo,relPath:p}])],'
    + '["Rename",()=>runCmd("githubSan.renameRepoPath",[{repoRoot:repo,relPath:p}])],'
    + '["Copy Path",()=>runCmd("githubSan.copyPath",[{scheme:"file",fsPath:repo+"/"+p}])]'
    + ']);return;}'
    + 'const c=ev.target.closest("[data-hash]");'
    + 'if(c){const node={kind:"commit",repoRoot:c.getAttribute("data-repo"),hash:c.getAttribute("data-hash"),shortHash:c.getAttribute("data-shorthash"),subject:c.getAttribute("data-subject"),author:c.getAttribute("data-author"),date:c.getAttribute("data-date")};'
    + 'showCtx(ev.clientX,ev.clientY,['
    + '["Show Patch",()=>runCmd("githubSan.showCommitPatch",[node])],'
    + '["Diff Commit with diff_san",()=>runCmd("githubSan.diffCommitWithDiffSan",[node])],'
    + '["Copy Commit Hash",()=>runCmd("githubSan.copyHistoryCommitHash",[node])],'
    + '["Open Commit on GitHub",()=>runCmd("githubSan.openHistoryCommitOnGitHub",[node])] ]);return;}'
    + '});'
    + 'document.addEventListener("click",ev=>{if(!ev.target.closest("#ctx"))hideCtx();});'
    + 'document.addEventListener("keydown",ev=>{if(ev.key==="Escape")hideCtx();});'
    + 'window.addEventListener("message",ev=>{const m=ev.data||{};'
    + 'if(m.cmd==="data"){DATA=m;render();}'
    + 'else if(m.cmd==="setMessage"){ta.value=m.value||"";LASTSUG=m.value||"";vscode.postMessage({cmd:"message",value:ta.value});}'
    + 'else if(m.cmd==="focusMessage"){ta.focus();ta.select();}'
    + '});';
  return pageShell(nonce, cspSource, body, script);
}
