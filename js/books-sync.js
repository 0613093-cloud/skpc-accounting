// ════════════════════════════════════════════════════════════
// 헌금·지출·찬조 장부 동기화 (모든 화면 공용)
//
// 왜 바꿨나
//  - 예전: 화면을 열 때마다 장부 전체(헌금 2만5천 건 + 지출 + 찬조)를 두 번씩 읽음
//    (getDocs 한 번 + 실시간 리스너 첫 응답 한 번) → Firestore 무료 한도(하루 읽기 5만 건)를
//    한두 번 접속으로 다 써 버려, 그 뒤 저장·조회가 「Quota exceeded」로 막힘
//  - 월간보고·부서보고 화면은 저장할 때마다 전체를 읽고 지운 뒤 다시 씀
//    → 한 번에 500건 넘는 묶음이라 늘 실패, 성공해도 수만 건 쓰기
//
// 지금 방식
//  - 기기에 받아 둔 장부를 그대로 쓰고, 서버에서는 「마지막으로 받은 뒤 바뀐 것」만 받음
//    (모든 저장에 _ts=서버 시각을 붙이고, where _ts > 마지막 시각 으로 실시간 구독)
//  - 삭제는 문서를 지우지 않고 {_del:true} 표시만 남김 → 다른 기기도 삭제를 알 수 있음
//  - 저장은 바뀐 건만, 바뀐 것이 없으면 서버에 아무것도 보내지 않음
//  - 저장 실패한 건은 기기에 적어 두었다가 다음 접속 때 다시 보냄
//  - 처음 한 번(이 기기에 기준점이 없을 때)만 전체를 읽음
// ════════════════════════════════════════════════════════════
import {
  collection, doc, getDocsFromServer, onSnapshot, query, where,
  writeBatch, serverTimestamp, Timestamp
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";

export const BOOK_COLS = {
  accountBook: 'skpc_offerings',
  expenseBook: 'skpc_expenses',
  sponsorBook: 'skpc_sponsors'
};
const FORMAT = '2';                         // 기준점 형식 — 바꾸면 모든 기기가 한 번 전체를 다시 받음 (2: 2026-12-27 휴대폰에 빠진 당일 자료 채우기)
const FORMAT_KEY = '_bkFormat';
const tsKey = k => '_bkTs_' + k;            // 마지막으로 받은 변경의 서버 시각(ms)
const dirtyKey = k => '_bkDirty_' + k;      // 서버 저장에 실패해 다시 보내야 할 건 {id:'set'|'del'}
const CHUNK = 450;                          // Firestore 묶음 한도 500 미만

function lsGet(k){ try{ const v = localStorage.getItem(k); return v === null ? null : JSON.parse(v); }catch(e){ return null; } }
function lsSet(k, v){
  try{ localStorage.setItem(k, JSON.stringify(v)); return true; }
  catch(e){
    console.error('[장부] 기기 저장 공간 부족:', k, e && e.message);
    if(!window._bkQuotaWarned){ window._bkQuotaWarned = true;
      setTimeout(function(){ alert('⚠️ 이 기기의 브라우저 저장 공간이 부족합니다.\n서버 저장은 계속되지만, 화면이 최신이 아닐 수 있습니다.\n관리 담당자에게 알려 주세요.'); }, 50); }
    return false;
  }
}
// 헌금 online 값 정리 — index.html _normalizeOnline 과 같은 규칙 (어느 화면에서 저장해도 같은 값)
export function normalizeOnline(v){
  if(v===undefined||v===null||v===false||v===0||v==='') return '현금입금';
  if(v===true||v===1) return '온라인입금';
  const vs=String(v).trim().replace(/\s+/g,'');
  if(!vs||vs==='0'||vs.toLowerCase()==='false') return '현금입금';
  if(vs==='1'||vs.toLowerCase()==='true') return '온라인입금';
  if(vs==='현금입금'||vs==='현금'||vs.toLowerCase()==='cash') return '현금입금';
  if(vs==='온라인입금'||vs==='온라인'||vs==='온라인송금'||vs==='계좌이체'||vs.toLowerCase()==='online') return '온라인입금';
  return '현금입금';
}
export const normalizeOffering = e => Object.assign({}, e, { online: normalizeOnline(e.online) });

function tsOf(data){ const t = data && data._ts; return (t && typeof t.toMillis === 'function') ? t.toMillis() : 0; }
// 서버 전용 표시(_ts·_del)를 뺀 장부 항목
function clean(data){ const o = Object.assign({}, data); delete o._ts; delete o._del; return o; }

/**
 * @param db Firestore 인스턴스
 * @param opts.normalize  {key: item=>item}  저장·수신 때 항목 정리 (예: 헌금 online 값)
 * @param opts.onChange   key=>void          다른 기기 변경이 반영됐을 때
 * @param opts.onStatus   s=>void            'saving'|'saved'|'offline'
 */
export function createBooks(db, opts){
  opts = opts || {};
  const norm = Object.assign({ accountBook: normalizeOffering }, opts.normalize || {});
  const N = k => (norm[k] || (x => x));
  const onChange = opts.onChange || function(){};
  const onStatus = opts.onStatus || function(){};

  const cache = { accountBook:{}, expenseBook:{}, sponsorBook:{} }; // 서버에 있다고 아는 상태 {id: JSON}
  const since = {};                // 구독 시작 시각(ms)
  let gen = 0;                     // 다른 기기 변경이 들어올 때마다 1씩
  const remoteGen = {};            // id → 들어온 차례
  const readGen = { accountBook:0, expenseBook:0, sponsorBook:0 };

  // 화면이 장부를 읽을 때 부름 — 읽은 뒤 다른 기기에서 들어온 건은 「내가 지운 것」으로 오해하지 않게
  function noteRead(key){ if(key in readGen) readGen[key] = gen; }
  // 화면 코드가 localStorage 에서 장부를 직접 읽어도 알 수 있게 (이 모듈 안의 읽기는 빼고)
  let internal = 0;
  if(!Storage.prototype._bkPatched){
    const pg = Storage.prototype.getItem;
    Storage.prototype.getItem = function(k){
      if(this === window.localStorage && !internal && window._bkNoteRead) window._bkNoteRead(k);
      return pg.call(this, k);
    };
    Storage.prototype._bkPatched = true;
  }
  window._bkNoteRead = noteRead;

  function sortBook(key, arr){
    if(key === 'accountBook') arr.sort((a,b) => (a.date||'').localeCompare(b.date||''));
    return arr;
  }

  function getDirty(key){ return lsGet(dirtyKey(key)) || {}; }
  function setDirty(key, d){
    if(Object.keys(d).length) lsSet(dirtyKey(key), d);
    else try{ localStorage.removeItem(dirtyKey(key)); }catch(e){}
  }

  // 처음 한 번 전체 받기
  async function fullLoad(key){
    const snap = await getDocsFromServer(collection(db, BOOK_COLS[key]));   // 인터넷이 끊겼을 때 빈 장부로 덮지 않게 서버 응답만
    const items = []; let maxTs = 0; const c = {};
    snap.forEach(d => {
      const data = d.data(); const t = tsOf(data); if(t > maxTs) maxTs = t;
      if(data._del) return;
      const item = N(key)(clean(data));
      if(item.id === undefined || item.id === null || item.id === '') item.id = d.id;
      items.push(item); c[String(item.id)] = JSON.stringify(item);
    });
    sortBook(key, items);
    const saved = lsSet(key, items);
    cache[key] = c;
    since[key] = maxTs;
    if(saved) localStorage.setItem(tsKey(key), String(maxTs));   // 기기에 못 담았으면 다음에 다시 받게
    console.log('[장부] ' + key + ' 전체 받기 ' + snap.size + '건 (처음 한 번)');
    return saved;
  }

  // 기기에 받아 둔 것을 기준점으로 (서버 읽기 0건)
  function loadLocal(key){
    const arr = lsGet(key);
    const ts = localStorage.getItem(tsKey(key));
    if(!Array.isArray(arr) || ts === null) return false;
    const c = {};
    arr.forEach(it => { if(it && it.id !== undefined) c[String(it.id)] = JSON.stringify(it); });
    // 저장 실패로 남은 건: 서버에 없다고 보고 다음 저장 때 다시 보냄
    const dirty = getDirty(key);
    Object.keys(dirty).forEach(id => { if(dirty[id] === 'del') c[id] = '"__dirty_del__"'; else delete c[id]; });
    cache[key] = c;
    since[key] = Number(ts) || 0;
    return true;
  }

  /** 장부 준비. 기준점이 있으면 서버를 읽지 않음. @returns 서버에서 전체를 받은 장부 이름 목록 */
  async function init(force){
    const fresh = force || localStorage.getItem(FORMAT_KEY) !== FORMAT;
    // 받아 둔 것을 먼저 올려 두면 전체 받기가 실패해도 그대로 쓸 수 있음. 아직 못 보낸 건이 있는 장부는 덮지 않음
    const need = Object.keys(BOOK_COLS).filter(k => { const had = loadLocal(k); return !had || (fresh && (force || !Object.keys(getDirty(k)).length)); });
    const saved = await Promise.all(need.map(fullLoad));
    if(saved.every(Boolean)) localStorage.setItem(FORMAT_KEY, FORMAT);
    return need;
  }

  // 다른 기기에서 바뀐 것만 실시간으로 받기
  const unsubs = [];
  function listen(){
    unsubs.splice(0).forEach(u => { try{ u(); }catch(e){} });
    Object.keys(BOOK_COLS).forEach(key => {
      const q = query(collection(db, BOOK_COLS[key]), where('_ts', '>', Timestamp.fromMillis(since[key] || 0)));
      unsubs.push(onSnapshot(q, snap => applyRemote(key, snap), err => {
        console.warn('[장부] ' + key + ' 실시간 수신 오류:', err.message);
        onStatus('offline');
      }));
    });
  }

  function applyRemote(key, snap){
    const changes = snap.docChanges();
    if(!changes.length) return;
    let arr = null, pos = null, changed = false;
    let maxTs = Number(localStorage.getItem(tsKey(key))) || 0;
    const ensure = () => {
      if(arr) return;
      internal++; try{ arr = lsGet(key) || []; } finally { internal--; } pos = new Map();
      arr.forEach((it, i) => { if(it) pos.set(String(it.id), i); });
    };
    changes.forEach(ch => {
      const d = ch.doc;
      if(d.metadata.hasPendingWrites) return;     // 이 기기에서 보낸 것 — 기기 장부가 이미 최신
      const data = d.data(); const id = d.id;
      const t = tsOf(data); if(t > maxTs) maxTs = t;
      remoteGen[id] = ++gen;
      if(ch.type === 'removed' || data._del){
        if(!(id in cache[key])) { ensure(); if(!pos.has(id)) return; }
        delete cache[key][id];
        ensure();
        if(pos.has(id)){ arr[pos.get(id)] = null; pos.delete(id); changed = true; }
        return;
      }
      const item = N(key)(clean(data));
      if(item.id === undefined || item.id === null || item.id === '') item.id = id;
      const j = JSON.stringify(item);
      if(cache[key][id] === j) return;           // 이미 알고 있는 내용 (내가 저장한 것이 돌아온 경우 등)
      cache[key][id] = j;
      ensure();
      if(pos.has(id)){
        const i = pos.get(id);
        if(JSON.stringify(arr[i]) === j) return;
        arr[i] = item;
      } else { pos.set(id, arr.length); arr.push(item); }
      changed = true;
    });
    const saved = !changed || lsSet(key, sortBook(key, arr.filter(Boolean)));
    if(saved && maxTs > 0) localStorage.setItem(tsKey(key), String(maxTs));   // 기기에 못 담았으면 기준 시각을 옮기지 않음 (다음 접속 때 다시 받음)
    if(changed) onChange(key);
  }

  function ensureIds(arr){
    let fixed = false;
    arr.forEach(it => { if(it && (it.id === undefined || it.id === null || it.id === '')){
      it.id = 'auto_' + Date.now() + '_' + Math.random().toString(36).slice(2, 9); fixed = true; } });
    const seen = new Map(); arr.forEach(it => { if(it) seen.set(String(it.id), it); });
    if(seen.size !== arr.length) fixed = true;
    return { arr: Array.from(seen.values()), fixed };
  }

  // 커밋 묶음 실행 — 실패하면 해당 건을 「다시 보낼 것」으로 적고 알고 있는 상태를 되돌림
  async function commitOps(key, ops){
    const col = BOOK_COLS[key];
    const c = cache[key];
    for(let i = 0; i < ops.length; i += CHUNK){
      const chunk = ops.slice(i, i + CHUNK);
      const before = chunk.map(op => [op.id, c[op.id]]);
      chunk.forEach(op => { if(op.type === 'set') c[op.id] = op.json; else delete c[op.id]; });
      const batch = writeBatch(db);
      chunk.forEach(op => {
        const ref = doc(db, col, op.id);
        if(op.type === 'set') batch.set(ref, Object.assign({}, op.item, { _ts: serverTimestamp() }));
        else batch.set(ref, { id: op.id, _del: true, _ts: serverTimestamp() });
      });
      try{
        await batch.commit();
        const dirty = getDirty(key); let touched = false;
        chunk.forEach(op => { if(op.id in dirty){ delete dirty[op.id]; touched = true; } });
        if(touched) setDirty(key, dirty);
      }catch(e){
        // 이번 묶음과 남은 묶음 모두 다시 보낼 것으로
        const rest = ops.slice(i);
        before.forEach(([id, v]) => { if(v === undefined) delete c[id]; else c[id] = v; });
        const dirty = getDirty(key);
        rest.forEach(op => { dirty[op.id] = op.type; });
        setDirty(key, dirty);
        throw e;
      }
    }
  }

  /** 장부 저장: 바뀐 건만 서버에 보냄. 바뀐 게 없으면 서버에 아무것도 안 보냄 */
  async function save(key, arrIn){
    if(!(key in BOOK_COLS)) return { written:0, deleted:0 };
    const r = ensureIds((arrIn || []).map(N(key)));
    const arr = r.arr;
    lsSet(key, arr);
    const prev = cache[key];
    const curr = new Map();
    arr.forEach(it => curr.set(String(it.id), JSON.stringify(it)));
    const ops = [];
    arr.forEach(it => { const id = String(it.id); const j = curr.get(id);
      if(prev[id] !== j) ops.push({ type:'set', id, item:it, json:j }); });
    Object.keys(prev).forEach(id => {
      if(curr.has(id)) return;
      if((remoteGen[id] || 0) > readGen[key]) return;   // 화면이 읽은 뒤 다른 기기에서 들어온 건 — 지운 게 아님
      ops.push({ type:'del', id });
    });
    if(!ops.length) return { written:0, deleted:0 };
    onStatus('saving');
    try{ await commitOps(key, ops); }
    catch(e){ onStatus('offline'); throw e; }
    onStatus('saved');
    const w = ops.filter(o => o.type === 'set').length;
    console.log('[장부] ' + key + ' 저장: 수정 ' + w + '건, 삭제 ' + (ops.length - w) + '건');
    return { written:w, deleted:ops.length - w };
  }

  /** 한 건 삭제 (서버에 삭제 표시) */
  async function remove(key, id){
    if(!(key in BOOK_COLS)) return;
    id = String(id);
    internal++; let cur; try{ cur = lsGet(key) || []; } finally { internal--; }
    const arr = cur.filter(it => it && String(it.id) !== id);
    lsSet(key, arr);
    await commitOps(key, [{ type:'del', id }]);
  }

  /** 지난번 저장에 실패한 건이 있으면 다시 보냄 */
  async function retryDirty(){
    for(const key of Object.keys(BOOK_COLS)){
      if(!Object.keys(getDirty(key)).length) continue;
      try{ readGen[key] = gen; internal++; let cur; try{ cur = lsGet(key) || []; } finally { internal--; } await save(key, cur); console.log('[장부] ' + key + ' 지난번 실패분 다시 보냄'); }
      catch(e){ console.warn('[장부] 다시 보내기 실패:', e.message); }
    }
  }

  return { init, listen, save, remove, retryDirty, noteRead };
}
