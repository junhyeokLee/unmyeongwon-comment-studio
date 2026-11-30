const id = new URLSearchParams(location.search).get('job');
const $ = name => document.getElementById(name);
const status = $('demo-status');
const draft = $('demo-draft');
const submit = $('demo-submit');

async function job(action = '', data) {
  if (!/^[a-f0-9-]{36}$/.test(id || '')) throw new Error('대시보드에서 시연을 시작하세요.');
  const response = await fetch(`/api/jobs/${id}${action}`, data === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  if (result.mode !== 'demo') throw new Error('로컬 시연 작업을 선택하세요.');
  return result;
}

function showResult(result) {
  draft.value = result.draft;
  draft.readOnly = true;
  $('demo-author').textContent = result.profile;
  $('demo-comment').textContent = result.draft;
  $('demo-result').hidden = false;
  status.textContent = '로컬 댓글 게시 및 확인 완료';
}

try {
  const current = await job();
  $('demo-profile').textContent = current.profile;
  $('demo-title').textContent = current.title;
  if (current.state === 'verified') {
    showResult(current);
  } else if (current.state === 'opening') {
    await job('/typing', {});
    draft.readOnly = false;
    draft.addEventListener('input', () => { submit.disabled = draft.value !== current.draft; });
    submit.addEventListener('click', async () => {
      submit.disabled = true;
      try { showResult(await job('/complete', { draft: draft.value })); }
      catch (error) { status.textContent = error.message; }
    }, { once: true });
    status.textContent = '한 글자씩 입력 중…';
    document.body.dataset.ready = 'true';
  } else {
    status.textContent = current.detail || '다른 크롬 창에서 이 작업을 진행 중입니다.';
  }
} catch (error) {
  status.textContent = error.message;
}
