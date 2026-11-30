export const samples = [
  {
    id: 'sample-a', title: '좋아하는데 왜 먼저 연락을 안 할까?', channel: '관계의 온도',
    publishedAt: '2026-11-30T09:00:00+09:00', thumb: ['먼저 연락', '누가 해야 할까?'], theme: 'plum',
    description: '연락의 속도보다 상대가 대화를 어떻게 이어가는지 살펴봅니다.',
    transcript: [{ time: '02:14', text: '답장 속도보다 질문의 방향을 보세요. 대화를 계속하고 싶으면 자연스럽게 질문이 돌아옵니다.' }],
    dilemma: '좋아하는 마음이 있어도 먼저 연락하지 않는 상대의 마음을 어떻게 알아볼까?',
    quote: '답장 속도보다 질문의 방향을 보세요.',
    draft: '답장 속도보다 질문의 방향을 보라는 말이 좋네요. 연락 횟수만 보던 사람한테 도움이 되겠어요. 관계에서 뭘 중요하게 보는지 궁금해서 운명원 연애 사주도 한 번 알아보고 싶어요.',
  },
  {
    id: 'sample-b', title: '헤어진 사람에게 다시 연락해도 될까?', channel: '연애의 문장',
    publishedAt: '2026-11-29T18:15:00+09:00', thumb: ['다시 연락', '해도 될까?'], theme: 'rust',
    description: '그리움과 익숙함이 헷갈릴 때, 보낼 말을 메모장에 먼저 적어 보자는 이야기.',
    transcript: [],
    dilemma: '다시 연락하고 싶은 마음이 그리움인지 익숙함인지 구분할 수 있을까?',
    quote: '보낼 말을 메모장에 먼저 적어 보자',
    draft: '보낼 말을 메모장에 먼저 적어 보자는 얘기가 와닿아요. 보내고 싶은 말이랑 다시 만나고 싶은 마음은 다를 수 있겠네요. 운명원 연애 사주에서는 이런 고민을 어떻게 보는지도 궁금해요.',
  },
  {
    id: 'sample-c', title: '편한 사람과 설레는 사람, 누구를 만나야 할까?', channel: '마음의 인터뷰',
    publishedAt: '2026-11-29T12:00:00+09:00', thumb: ['편안함과', '설렘 사이'], theme: 'moss',
    description: '관계를 이어가고 싶을 때 내가 중요하게 보는 기준을 돌아봅니다.',
    transcript: [{ time: '04:36', text: '설렘보다 말실수한 다음 날에도 편하게 만날 수 있는지가 더 중요할 때가 있어요.' }],
    dilemma: '연애 상대를 고를 때 설렘과 편안함 중 어느 감정을 더 믿어야 할까?',
    quote: '말실수한 다음 날에도 편하게 만날 수 있는지',
    draft: '말실수한 다음 날에도 편하게 만날 수 있는지가 중요하다는 말, 기억에 남아요. 내가 편하게 느끼는 관계가 뭔지 운명원 연애 사주에서는 어떻게 풀어주는지도 궁금해요.',
  },
  {
    id: 'sample-d', title: '썸이 길어질수록 불안해지는 이유', channel: '사이연구소',
    publishedAt: '2026-11-28T19:30:00+09:00', thumb: ['길어지는 썸', '어디쯤일까'], theme: 'blue',
    description: '사이의 이름을 정하는 이야기보다 서로의 기대를 먼저 확인하는 방법.',
    transcript: [{ time: '01:48', text: '관계의 이름보다 기대의 간격을 먼저 확인해 보세요.' }],
    dilemma: '관계가 모호할 때 부담 없이 상대와 기대를 맞춰볼 수 있을까?',
    quote: '기대의 간격을 먼저 확인해 보세요.',
    draft: '기대의 간격을 먼저 확인하라는 말 덕분에 어디서부터 대화할지 알겠어요. 서로 생각을 물어보고 나서, 운명원 연애 사주에서는 제 연애 성향을 어떻게 보는지도 궁금하네요.',
  },
];

export function summary(video) {
  const { id, title, channel, publishedAt, thumb, theme, thumbnail, views, velocity } = video;
  return { id, title, channel, publishedAt, thumb, theme, thumbnail, views, velocity };
}
