// Embedded into both Next.js page bundles. Use the existing authenticated
// dashboard API; never read provider keys or issue an audio request here.
export function SpeechMenu({ kind, hooks, jsx }) {
  const tts = kind === 'tts';
  const alias = tts ? 'amadeus-tts' : 'amadeus-asr';
  const options = tts ? [
    ['selfhosted-tts/amadeus-tts/kurisu-v1', 'Fish S3 Pro Free → S3 Pro → 本地 S2 Pro（默认）'],
    ['selfhosted-tts/amadeus-paid/kurisu-v1', 'Fish S3 Pro（付费）→ 本地 S2 Pro'],
    ['selfhosted-tts/amadeus-local/kurisu-v1', '仅本地 Fish S2 Pro'],
  ] : [
    ['selfhosted-stt/qwen-audio-3.1-asr-flash', 'Qwen Audio 3.1 ASR Flash（默认）'],
    ['openai/gpt-4o-transcribe', 'OpenAI API · GPT-4o Transcribe'],
    ['cx/transcribe', 'Codex · Transcribe'],
  ];
  const [current, setCurrent] = hooks.useState('');
  const [choice, setChoice] = hooks.useState('');
  const [message, setMessage] = hooks.useState('正在读取…');
  const [busy, setBusy] = hooks.useState(false);
  const path = '/api/models/alias';
  async function read() {
    const response = await fetch(path, {cache: 'no-store'});
    if (!response.ok) throw Error();
    const model = (await response.json()).aliases?.[alias];
    if (tts && model === 'selfhosted-tts/qwen3-tts-1.7b/kurisu-v1') return options[0][0];
    if (!options.some(([id]) => id === model)) throw Error();
    return model;
  }
  hooks.useEffect(() => {
    let live = true;
    read().then(model => {
      if (!live) return;
      setCurrent(model);
      setChoice(model);
      setMessage('');
    }).catch(() => { if (live) setMessage('无法识别当前路由，请检查别名或刷新页面。'); });
    return () => { live = false; };
  }, [alias]);
  async function save() {
    if (busy || !current || choice === current || !options.some(([id]) => id === choice)) return;
    setBusy(true);
    try {
      if (await read() !== current) {
        setMessage('设置已在其他页面更改，请刷新后再试。');
        setCurrent('');
        return;
      }
      const response = await fetch(path, {method: 'PUT', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({alias, model: choice})});
      if (!response.ok || await read() !== choice) throw Error();
      setCurrent(choice);
      setMessage('已保存，下次请求生效。');
    } catch {
      setMessage('未能确认保存结果，请刷新后核对。');
    } finally { setBusy(false); }
  }
  const title = tts ? 'Kurisu · 语音合成' : 'Amadeus · 语音识别';
  const status = options.find(([id]) => id === current)?.[1];
  return jsx('section', {className:'flex flex-col gap-3 p-4 rounded-xl border border-border', children:[
    jsx('h3', {className:'font-semibold text-sm', children:title}, 'title'),
    jsx('div', {className:'text-xs text-text-muted', children:alias + (status ? ' · 当前 ' + status : '')}, 'current'),
    jsx('select', {'aria-label':title, className:'w-full p-2 rounded-lg border border-border bg-background text-sm',
      value:choice, disabled:busy || !current, onChange:event => { setChoice(event.target.value); setMessage(''); },
      children:options.map(([id,label]) => jsx('option',{value:id,children:label},id))}, 'select'),
    jsx('p', {className:'text-xs text-text-muted', children:tts
      ? '仅更改 Kurisu 的合成路线，保留音色和情绪。云端合成可能产生费用。'
      : '所有使用此别名的识别请求都会将音频发送给所选服务。请确认账号权限和费用。'}, 'note'),
    jsx('div', {className:'flex items-center gap-3', children:[
      jsx('button',{type:'button',onClick:save,disabled:busy || !current || current === choice,
        className:'px-3 py-1 rounded-lg bg-primary text-white text-sm disabled:opacity-50',
        children:busy ? '保存中…' : '保存设置'},'save'),
      jsx('span',{role:'status',className:'text-xs text-text-muted',children:message},'message'),
    ]}, 'actions'),
  ]});
}
