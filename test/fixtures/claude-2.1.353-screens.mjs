// Claude Code 2.1.353's prompt screens, drawn in a 110x50 tmux pane with
// their styles taken off (paths changed). HerdRabbit read Claude Code 2.1.322's.

// A tool approval (Code Mode shows `⎿  $ touch …` in place of `● Bash(`), its hint ending in esc to cancel.
export const approval = ` Create empty probe file hr-probe-file.txt

╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 touch hr-probe-file.txt
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌

 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and always allow access to /work/probe from this project
   3. Yes, and switch to auto mode · auto mode handles these prompts for you
   4. No

 tab to amend · ctrl+x r to report unwanted prompt · esc to cancel
`;

// A plan: its text under `Ready to code?` between dashed rules, the question under a solid rule.
export const plan = ` Context

 프로젝트에 인사말을 담은 README.md가 없어 추가한다. 기대 결과물: 작업 디렉터리 루트의 README.md 한 개
 ("Hello" 인사).

 의도

 사용자는 "hello"라고 인사하는 README.md 파일을 원한다.

 단계

 1. 대상 위치 확정: /work/probe/README.md (기존 파일 없음 가정, 있으면
    덮어쓰기 전 내용 확인)
 2. README.md 작성: # Hello 제목과 Hello, world! 인사 한 줄을 넣는다.
 3. 검증: 파일이 생성되었고 내용이 의도대로인지 cat으로 확인한다.

 검증

 cat /work/probe/README.md 출력에 인사말이 보이면 완료.
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌

──────────────────────────────────────────────────────────────────────────────────────────────────────────────
 Would you like to proceed?

 ❯ 1. Yes, and use auto mode
   2. Yes, manually approve edits
   3. Tell Claude what to change
      shift+tab to approve with this feedback

 ctrl+g to edit in Vim · ~/.claude/plans/write-a-3-step-plan-fuzzy-glade.md · esc to cancel
`;

// One AskUserQuestion, one choice.
export const question = `
  Which color?
  ❯ 1. Red
       Red
    2. Blue
       Blue
    3. Type something else

  ↑/↓ to navigate · enter to select · esc to cancel
`;

// Several questions, the first one shown.
export const questionTabs = `
  Which color?
  ❯ 1. Red
       Red
    2. Blue
       Blue
    3. Type something else

  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel
`;

// Several questions, the second a multiple choice with one checked.
export const questionMulti = `  Ask  Color ✔   Sizes ✔   Submit

  Which sizes?
  ❯ 1. [✔] Small
           Small
    2. [ ] Large
           Large
    3. [ ] Type something else
       Next

  ↑/↓ to navigate · ←/→ to switch · space to toggle · esc to cancel
`;

// The review of several answers.
export const questionReview = `  Color:  Red
  Sizes:  Small

  ❯ 1. Submit answers
    2. Cancel

  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel
`;

// /model: its Enter saves a default.
export const model = `  ❯ 1.  Default (recommended) ✔  Opus 5.5 · For complex work and everyday tasks
    2.  Opus 5.5                 For complex work and everyday tasks
    3.  Sonnet 5.5               Most efficient for simpler tasks
    4.  Fable 5.2                For your toughest challenges
    5.  Haiku 5.5                Fastest for quick answers
    ▸   More models

  ◐ Medium effort (default) ←/→ to adjust

  ↑/↓ to navigate · s to use this session only · enter to save · esc to cancel
`;

// /effort: its Enter saves a default.
export const effort = `                        Faster                             Smarter
                        ──────────▲───────────────────────────────      Ultracode  off
                        low     medium     high     xhigh      max      tab to toggle

                                       The default effort for this model

  ←/→ to adjust · s to use this session only · enter to save · esc to cancel
`;
