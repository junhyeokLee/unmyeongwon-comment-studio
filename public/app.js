const $ = (id) => document.getElementById(id);
const ui = Object.fromEntries([
  'connection', 'load', 'video-filter', 'link-form', 'url', 'list-label', 'video-count', 'video-list', 'video-info',
  'analysis-empty', 'transcript-box', 'transcript', 'generate', 'analysis', 'selected-channel', 'draft-origin',
  'selected-title', 'dilemma', 'evidence-source', 'evidence-time', 'evidence-quote', 'char-count', 'draft',
  'draft-note', 'analysis-status', 'profile', 'profile-setup-panel', 'profile-setup', 'quota-count', 'quota-bar', 'timeline', 'input-step', 'verify-step',
  'delivery-picker', 'delivery', 'api-setup-panel', 'api-account', 'api-oauth-start', 'api-oauth-refresh', 'profile-label', 'profile-step',
  'publish', 'publish-note', 'publish-status', 'manual-tools', 'copy', 'verify-form', 'comment-link', 'release',
  'result-link', 'reload-history', 'history-empty', 'history-wrap', 'history',
].map(id => [id, $(id)]));

let mode = 'demo';
let feed = 'new';
let videos = [];
let selected;
let analysis;
let jobs = [];
let busy = false;
let setupPending = false;
let deliveryPreference;
let oauthAccount;
let oauthStatusPending = false;
let oauthStatusError = '';
let oauthStatusRequest = 0;
let stream = 0;
let selection = 0;
let activity = 0;
let submission = 0;
let configured;
const korean = new Intl.Segmenter('ko', { granularity: 'grapheme' });
const clock = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const day = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'long', day: 'numeric' });
const automaticProfile = '유튜브1';
const activeStates = ['opening', 'typing', 'posting'];
const statusText = {
  opening: '프로필 여는 중', typing: '입력 중', posting: '게시 확인 중',
  manual: '확인 대기', review: '게시 결과 확인 필요', verified: '확인 완료', failed: '종료·실패',
};
const activityMode = () => mode === 'demo' ? 'demo' : 'manual';
const selectedJob = () => selected && !selected.draftOnly
  ? jobs.find(job => job.video === selected.id && job.state !== 'failed')
  : undefined;
const jobStatus = job => job.delivery === 'api' && job.state === 'opening' ? '채널 연결 확인 중' : statusText[job.state];

function availableDeliveries() {
  if (mode !== 'live' || !selected || selected.draftOnly || !analysis?.analysisId) return [];
  const testProfile = ui.profile.value === automaticProfile;
  const options = [];
  if (testProfile && configured?.youtubeAutomatic === true && analysis.automaticAllowed === true) options.push('automatic');
  if (testProfile && configured?.youtubeApiPosting === true && analysis.apiPostingAllowed === true) options.push('api');
  if (analysis.manualAllowed) options.push('manual');
  return options;
}

function selectedDelivery(options = availableDeliveries()) {
  return options.includes(deliveryPreference) ? deliveryPreference : options[0];
}

async function api(path, data) {
  const response = await fetch(`/api/${path}`, data === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
  });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error);
  return value;
}

function node(tag, name, value) {
  const element = document.createElement(tag);
  if (name) element.className = name;
  if (value) element.textContent = value;
  return element;
}

function message(target, text, error = false) {
  target.hidden = !text;
  target.textContent = text || '';
  target.classList.toggle('error', error);
}

function clearPanels() {
  selected = undefined;
  analysis = undefined;
  deliveryPreference = undefined;
  ui.analysis.hidden = true;
  ui['analysis-empty'].hidden = false;
  ui['transcript-box'].hidden = true;
  ui['analysis-empty'].querySelector('strong').textContent = '영상의 맥락을 확인하세요.';
  ui.transcript.value = '';
  ui['comment-link'].value = '';
  message(ui['analysis-status'], '');
  message(ui['publish-status'], '');
  renderWorkflow();
}

function renderVideos() {
  ui['video-count'].textContent = videos.length ? `${videos.length}개` : '';
  ui['video-list'].replaceChildren(...videos.map(video => {
    const button = node('button', 'video-row');
    button.type = 'button';
    button.setAttribute('aria-pressed', String(selected?.id === video.id && selected.draftOnly === video.draftOnly));
    const thumb = node('span', `thumb ${video.theme || ''}`);
    if (video.thumbnail) {
      const img = node('img');
      img.src = video.thumbnail;
      img.alt = '';
      img.loading = 'lazy';
      thumb.append(img);
    } else if (video.thumb) {
      thumb.setAttribute('aria-hidden', 'true');
      thumb.append(node('i', ''), ...video.thumb.map(text => node('span', '', text)));
    }
    const details = node('span', 'video-details');
    details.append(node('strong', '', video.title), node('span', '', video.channel));
    const date = video.publishedAt ? day.format(new Date(video.publishedAt)) : '';
    const secondLine = video.velocity ? `${date} · 시간당 평균 ${video.velocity.toLocaleString()}회` : date;
    details.append(node('span', '', secondLine));
    button.append(thumb, details);
    button.onclick = () => selectVideo(video);
    return button;
  }));
}

function renderWorkflow() {
  const job = selectedJob();
  const draftOnly = selected?.draftOnly === true;
  const options = availableDeliveries();
  const delivery = selectedDelivery(options);
  const workflow = job?.delivery ?? delivery;
  const officialApi = delivery === 'api';
  const apiWorkflow = workflow === 'api';
  const automatic = delivery === 'automatic';
  const automaticWorkflow = workflow === 'automatic';
  const review = job?.state === 'review';
  const canPublish = mode === 'demo' || Boolean(delivery && (!officialApi || (oauthAccount && !oauthStatusPending)));
  const steps = { opening: 1, typing: 2, posting: 3, manual: 2, review: 3, verified: 4 };
  const current = job ? steps[job.state] : 0;
  [...ui.timeline.children].forEach((step, index) => {
    step.classList.toggle('active', index + 1 === current);
    step.classList.toggle('done', index + 1 < current);
  });
  ui['profile-label'].textContent = apiWorkflow ? '게시 프로필' : '크롬 프로필';
  ui['profile-step'].textContent = apiWorkflow ? '채널 연결 확인' : '프로필 열기';
  ui['input-step'].textContent = mode === 'demo' ? '댓글 입력' : apiWorkflow ? '공식 API로 게시' : automaticWorkflow ? '댓글 자동 입력' : '유튜브에서 직접 게시';
  ui['verify-step'].textContent = mode === 'demo' ? '시연 결과 확인' : apiWorkflow || automaticWorkflow ? '게시 및 댓글 확인' : '댓글 링크 확인';
  ui.publish.firstChild.textContent = mode === 'demo' ? '시연 시작' : draftOnly ? '초안 전용' : officialApi ? '공식 API 게시' : automatic ? '유튜브 자동 게시' : '크롬에서 댓글 달기';
  const waitingForSetup = mode === 'live' && setupPending;
  const jobActive = Boolean(job && job.state !== 'verified');
  ui.publish.disabled = !analysis || busy || waitingForSetup || jobActive || !canPublish;
  if (officialApi && job) ui.publish.disabled = true;
  ui.profile.disabled = draftOnly || busy || waitingForSetup || jobActive;
  ui['delivery-picker'].hidden = !options.includes('api') || options.length < 2;
  for (const option of ui.delivery.options) {
    option.hidden = option.disabled = !options.includes(option.value);
  }
  ui.delivery.value = delivery ?? '';
  ui.delivery.disabled = busy || waitingForSetup || jobActive;
  ui['profile-setup-panel'].hidden = !automatic || Boolean(job);
  ui['profile-setup'].disabled = busy || setupPending;
  ui['api-setup-panel'].hidden = !officialApi || Boolean(job);
  ui['api-account'].textContent = oauthStatusPending ? '채널 연결을 확인하는 중…'
    : oauthStatusError || (oauthAccount ? `연결된 채널 ${oauthAccount.handle}` : 'Google 계정을 연결하세요.');
  ui['api-oauth-start'].textContent = oauthAccount ? '채널 다시 연결' : 'Google 계정 연결';
  ui['api-oauth-refresh'].disabled = busy || oauthStatusPending;
  ui['manual-tools'].hidden = job?.state !== 'manual' && !review;
  ui.copy.hidden = review;
  ui.release.hidden = review;
  const receipt = review && job.delivery === 'api' && job.link?.startsWith('https://www.youtube.com/watch?');
  ui['result-link'].hidden = job?.state !== 'verified' && !receipt;
  ui['result-link'].firstChild.textContent = receipt ? '게시 응답의 댓글 열기' : '댓글 보기';
  if ((receipt || job?.state === 'verified') && job.link) ui['result-link'].href = job.link;
  else ui['result-link'].removeAttribute('href');
  if (mode === 'demo') {
    ui['publish-note'].textContent = '별도 크롬 프로필에서 로컬 댓글 입력과 게시를 시연합니다.';
  } else if (draftOnly) {
    ui['publish-note'].textContent = '급상승 후보는 댓글 초안까지만 준비할 수 있습니다.';
  } else if (review) {
    ui['publish-note'].textContent = '유튜브에서 게시 여부를 확인하고, 게시됐다면 해당 댓글의 공유 링크를 입력하세요.';
  } else if (apiWorkflow) {
    ui['publish-note'].textContent = '연결한 채널로 지정 테스트 영상에 댓글 한 건을 게시하고 결과를 확인합니다.';
  } else if (automaticWorkflow) {
    ui['publish-note'].textContent = '승인된 테스트 영상에서 댓글 한 건을 자동 입력하고 게시한 뒤 결과를 확인합니다.';
  } else if (canPublish) {
    ui['publish-note'].textContent = '크롬에서 직접 게시한 뒤 댓글의 공유 링크를 확인합니다.';
  } else {
    ui['publish-note'].textContent = '실제 게시는 설정에 등록한 운영자 소유 영상에서만 열립니다.';
  }
}

async function refreshOauthStatus() {
  if (selectedDelivery() !== 'api') return;
  const request = ++oauthStatusRequest;
  oauthStatusPending = true;
  oauthStatusError = '';
  renderWorkflow();
  try {
    const result = await api('youtube/oauth/status');
    if (request !== oauthStatusRequest) return;
    const handle = typeof result.handle === 'string' ? result.handle.trim() : '';
    oauthAccount = result.connected === true && handle ? { handle } : undefined;
    if (result.connected === true && !handle) oauthStatusError = '연결된 유튜브 채널을 확인할 수 없습니다.';
  } catch (error) {
    if (request !== oauthStatusRequest) return;
    oauthAccount = undefined;
    oauthStatusError = error.message || '채널 연결을 확인할 수 없습니다.';
  } finally {
    if (request === oauthStatusRequest) {
      oauthStatusPending = false;
      renderWorkflow();
    }
  }
}

async function loadVideos() {
  const request = ++stream;
  const requestedFeed = mode === 'demo' ? 'demo' : feed;
  ui.load.disabled = true;
  ui['video-info'].textContent = '영상 목록을 불러오는 중…';
  try {
    const result = await api(`videos?mode=${requestedFeed}`);
    if (request !== stream) return;
    // Preserve the feed of each result while the list and selected video change independently.
    videos = result.map(video => ({ ...video, draftOnly: requestedFeed === 'rising' }));
    ui['video-info'].textContent = !videos.length
      ? '조건에 맞는 영상이 없습니다.'
      : requestedFeed === 'rising'
        ? '초안 전용 · 조회수 1,000~5,000회, 업로드 이후 시간당 평균 150회 이상'
        : '';
  } catch (error) {
    if (request === stream) ui['video-info'].textContent = error.message;
  } finally {
    if (request === stream) {
      ui.load.disabled = false;
      renderVideos();
    }
  }
}

function selectVideo(video) {
  clearPanels();
  selected = video;
  renderVideos();
  if (mode === 'live') {
    ui['transcript-box'].hidden = false;
    ui['analysis-empty'].querySelector('strong').textContent = video.title;
  }
  refreshActivity().catch(() => {});
  return generate();
}

function updateLength() {
  const length = [...korean.segment(ui.draft.value.trim())].length;
  ui['char-count'].textContent = `${length} / 120자`;
  ui['char-count'].classList.toggle('invalid', length < 40 || length > 120);
}

async function generate() {
  if (!selected) return;
  const request = ++selection;
  const video = selected;
  const current = () => request === selection && selected === video;
  ui.generate.disabled = true;
  analysis = undefined;
  ui.analysis.hidden = true;
  renderWorkflow();
  message(ui['analysis-status'], mode === 'demo' ? '시연 초안을 불러오는 중…' : '영상 근거와 참고 댓글을 확인하는 중…');
  try {
    const result = await api('analyze', { id: video.id, transcript: ui.transcript.value, draftOnly: video.draftOnly });
    if (!current()) return;
    analysis = result;
    for (const [key, value] of [
      ['selected-channel', result.channel], ['selected-title', result.title],
      ['draft-origin', result.sample ? '시연 초안' : 'Gemini 생성'], ['dilemma', result.dilemma],
      ['evidence-source', result.evidence.label], ['evidence-time', result.evidence.time],
      ['evidence-quote', `“${result.evidence.quote}”`], ['draft-note', result.commentsState],
    ]) ui[key].textContent = value;
    ui['evidence-time'].hidden = !result.evidence.time;
    ui.draft.value = result.draft;
    updateLength();
    ui.analysis.hidden = false;
    ui['analysis-empty'].hidden = true;
    message(ui['analysis-status'], '');
    renderWorkflow();
    refreshOauthStatus();
  } catch (error) {
    if (current()) message(ui['analysis-status'], error.message, true);
  } finally {
    if (request === selection) ui.generate.disabled = false;
  }
}

async function refreshActivity() {
  const request = ++activity;
  const result = await api(`activity?mode=${activityMode()}`);
  if (request !== activity) return;
  jobs = result.jobs;
  ui['quota-count'].textContent = `${result.count} / ${result.limit}`;
  ui['quota-bar'].max = result.limit;
  ui['quota-bar'].value = result.count;
  ui['history-wrap'].hidden = !jobs.length;
  ui['history-empty'].hidden = Boolean(jobs.length);
  ui.history.replaceChildren(...jobs.map(job => {
    const row = node('tr');
    const status = node('td');
    status.append(node('span', `state-pill ${job.state}`, jobStatus(job)));
    if (job.detail) status.append(node('small', '', job.detail));
    if (['failed', 'review'].includes(job.state) && job.link?.startsWith('/captures/')) {
      const capture = node('a', 'capture-link', job.state === 'review' ? '확인 화면' : '실패 화면');
      capture.href = job.link;
      capture.target = '_blank';
      capture.rel = 'noopener';
      status.append(capture);
    }
    if ((job.mode === 'demo' && ['opening', 'typing'].includes(job.state)) ||
      (job.mode === 'manual' && (!job.delivery || job.delivery === 'manual') && job.state === 'opening')) {
      const cancel = node('button', 'text-button', '시작 작업 종료');
      cancel.onclick = async () => {
        if (!window.confirm('아직 게시되지 않은 작업을 종료할까요?')) return;
        try { await api(`jobs/${job.id}/release`, { confirm: true }); await refreshActivity(); }
        catch (error) { message(ui['publish-status'], error.message, true); }
      };
      status.append(cancel);
    }
    row.append(node('td', '', clock.format(new Date(job.created))), node('td', '', job.title), node('td', '', job.profile), node('td', 'history-comment', job.draft), status);
    return row;
  }));
  renderWorkflow();
}

async function publish() {
  if (!selected || ui.publish.disabled) return;
  const delivery = selectedDelivery();
  const draft = delivery === 'api' ? ui.draft.value.normalize('NFC').trim() : ui.draft.value;
  if (delivery === 'api' && (!oauthAccount || !window.confirm(
    `공식 API로 실제 댓글을 게시할까요?\n\n채널 ${oauthAccount.handle}\n영상 ${selected.title} (${selected.id})\n\n${draft}`,
  ))) return;
  const request = ++submission;
  busy = true;
  const video = selected;
  const initialMode = mode;
  const current = () => request === submission && mode === initialMode && selected === video;
  renderWorkflow();
  message(ui['publish-status'], delivery === 'api' ? '채널과 게시 대상을 확인하는 중…' : '프로필 여는 중…');
  try {
    let job = await api('jobs', {
      video: video.id, profile: ui.profile.value, draft,
      ...(initialMode === 'live' && { analysisId: analysis.analysisId, delivery }),
      ...(delivery === 'api' && { confirmApi: true }),
    });
    while (activeStates.includes(job.state) && current()) {
      await refreshActivity();
      if (current()) message(ui['publish-status'], jobStatus(job));
      await new Promise(resolve => setTimeout(resolve, 350));
      job = await api(`jobs/${job.id}`);
    }
    if (current()) {
      await refreshActivity();
      if (current()) message(ui['publish-status'], job.detail || jobStatus(job), job.state === 'failed' || job.state === 'review');
    }
  } catch (error) {
    if (current()) message(ui['publish-status'], error.message, true);
    if (delivery === 'api' && current()) refreshOauthStatus();
  } finally {
    if (request === submission) busy = false;
    renderWorkflow();
  }
}

function switchMode(next) {
  if (mode === next) return;
  ++stream;
  ++selection;
  ++activity;
  ++submission;
  busy = false;
  mode = next;
  jobs = [];
  videos = [];
  ui.load.disabled = false;
  ui.generate.disabled = false;
  ui['video-filter'].hidden = mode !== 'live';
  ui['link-form'].hidden = mode !== 'live';
  ui['list-label'].textContent = mode === 'demo' ? '시연 영상' : '유튜브 영상';
  ui['video-info'].textContent = mode === 'live' && configured && !configured.youtube
    ? '실제 영상을 불러오려면 YouTube API 키를 설정하세요.'
    : '영상을 불러온 뒤 목록에서 선택하세요.';
  document.querySelectorAll('[data-mode]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.mode === mode)));
  clearPanels();
  renderVideos();
  refreshActivity().catch(() => {});
}

document.querySelectorAll('[data-mode]').forEach(button => button.onclick = () => switchMode(button.dataset.mode));
document.querySelectorAll('[data-feed]').forEach(button => button.onclick = () => {
  feed = button.dataset.feed;
  document.querySelectorAll('[data-feed]').forEach(tab => tab.setAttribute('aria-pressed', String(tab.dataset.feed === feed)));
  loadVideos();
});
ui.load.onclick = loadVideos;
ui.generate.onclick = generate;
ui.draft.oninput = updateLength;
ui.publish.onclick = publish;
ui.profile.onchange = () => {
  renderWorkflow();
  refreshOauthStatus();
};
ui.delivery.onchange = () => {
  deliveryPreference = ui.delivery.value;
  renderWorkflow();
  refreshOauthStatus();
};
ui['api-oauth-start'].onclick = event => {
  if (selectedDelivery() !== 'api' || busy || selectedJob()) {
    event.preventDefault();
    return;
  }
  ++oauthStatusRequest;
  oauthAccount = undefined;
  oauthStatusPending = false;
  oauthStatusError = '';
  renderWorkflow();
};
ui['api-oauth-refresh'].onclick = refreshOauthStatus;
window.addEventListener('focus', refreshOauthStatus);
ui['profile-setup'].onclick = async () => {
  if (selectedDelivery() !== 'automatic' || busy || setupPending || selectedJob()) return;
  const video = selected;
  setupPending = true;
  renderWorkflow();
  message(ui['publish-status'], '테스트 계정 창을 여는 중…');
  try {
    await api('profile/setup', { profile: automaticProfile });
    if (selected === video) message(ui['publish-status'], '열린 크롬에서 승인된 테스트 계정으로 로그인한 뒤 돌아오세요.');
  } catch (error) {
    if (selected === video) message(ui['publish-status'], error.message, true);
  } finally {
    setupPending = false;
    renderWorkflow();
  }
};
ui['reload-history'].onclick = () => refreshActivity().catch(error => message(ui['publish-status'], error.message, true));
ui['link-form'].onsubmit = async event => {
  event.preventDefault();
  const request = ++stream;
  ui.load.disabled = false;
  try {
    const result = await api(`video?input=${encodeURIComponent(ui.url.value)}`);
    if (request !== stream) return;
    const video = { ...result, draftOnly: false };
    videos = [video, ...videos.filter(item => item.id !== video.id)];
    ui['video-info'].textContent = '';
    selectVideo(video);
  } catch (error) {
    if (request === stream) ui['video-info'].textContent = error.message;
  }
};
ui.copy.onclick = async () => {
  const job = selectedJob();
  const video = selected;
  if (job?.state !== 'manual') return;
  try {
    await navigator.clipboard.writeText(job.draft);
    if (selected === video) message(ui['publish-status'], '예약한 댓글을 복사했습니다.');
  } catch {
    if (selected === video) message(ui['publish-status'], '복사할 수 없습니다. 기록에서 댓글을 선택해 복사하세요.', true);
  }
};
ui['verify-form'].onsubmit = async event => {
  event.preventDefault();
  const job = selectedJob();
  const video = selected;
  if (!job || !['manual', 'review'].includes(job.state)) return;
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  try {
    const result = await api(`jobs/${job.id}/verify`, { link: ui['comment-link'].value });
    await refreshActivity();
    if (selected === video) message(ui['publish-status'], result.detail);
  } catch (error) {
    if (selected === video) message(ui['publish-status'], error.message, true);
  } finally { button.disabled = false; }
};
ui.release.onclick = async () => {
  const job = selectedJob();
  const video = selected;
  if (job?.state !== 'manual' || !window.confirm('유튜브에 댓글을 게시하지 않았음을 확인할까요?')) return;
  try {
    const result = await api(`jobs/${job.id}/release`, { confirm: true });
    await refreshActivity();
    if (selected === video) message(ui['publish-status'], result.detail);
  } catch (error) {
    if (selected === video) message(ui['publish-status'], error.message, true);
  }
};

api('settings').then(result => {
  configured = result;
  ui.connection.textContent = result.youtube && result.ai ? 'API 연결 설정됨' : '로컬 실행';
  renderWorkflow();
  refreshOauthStatus();
}).catch(() => { ui.connection.textContent = '연결 확인 필요'; });
refreshActivity().catch(() => {});
