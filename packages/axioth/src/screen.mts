// 화면에 내는 글을 씻는다. 이름, 주소, 오류 글은 자료나 프로젝트 파일이나 서버에서 온다: 그 안의 제어 글자가 앞줄을 덮거나,
// 보이지 않는 글자가 다른 이름처럼 보이게 할 수 있다. 확인을 받는 화면은 모두 여기를 거친다.
/** 제어 글자, 방향 글자, 줄을 나누는 글자, 짝 없는 서로게이트, 보이지 않는 글자(폭 없는 글자, 채움 글자, 변이 선택자). */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu;

/** 밖에서 온 값 하나. 줄을 바꾸지 못하고, 길면 자른다(긴 이름이 줄을 넘겨 가짜 줄처럼 보이지 않게). */
export function safe(value: unknown, max = 300) {
  const text = [...String(value).replace(HIDDEN, '?')];
  return text.length > max ? text.slice(0, max - 1).join('') + '…' : text.join('');
}
/** 이미 짜 놓은 여러 줄의 글. 우리가 넣은 줄바꿈과 탭만 남긴다. */
export const wash = (text: unknown) => String(text).replace(HIDDEN, (ch) => (ch === '\n' || ch === '\t' ? ch : '?'));
/** console 대신 쓴다. */
export const screen = { log: (text = '') => console.log(wash(text)), error: (text = '') => console.error(wash(text)) };
