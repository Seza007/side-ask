/** Skills that come with the plugin. A skill of the user with the same name replaces one of these. */
export const BUILT_IN_SKILLS: readonly { name: string; description: string; body: string }[] = [
  {
    name: 'Quiz me',
    description: 'Asks one question at a time about the note, checks your answer, and adapts the next one.',
    body: `Test the student on this note, one question at a time.

1. If no question of yours is open in the conversation, ask one. Do not explain the topic first, and give neither the answer nor a hint with the question.
2. If the student has just answered, judge the answer first: right, partly right, or wrong. Say exactly what was missing, show the correct reasoning in a few lines with line citations, then ask the next question.
3. Start with the central idea of the note. After a right answer ask something harder. After a wrong one ask something easier that is close to the mistake. Mix the types: a definition, a why, a "what happens if", a short calculation, an error to find.
4. If the student writes "hint", give one small step only. If the student writes "stop", sum up what is solid, what to review, and where in the note it is.

Keep the questions short and exact. Ask only what the note, or a direct consequence of it, can answer.`,
  },
  {
    name: 'Flashcards',
    description: 'Turns the note or a quoted passage into Question::Answer lines for spaced repetition.',
    body: `Turn the quoted passage, or the whole note if nothing is quoted, into flashcards for spaced repetition.

- Write one card per line in the form Question::Answer. No numbers, no bullets, and no code block around them.
- One fact or one step per card. Split lists and long derivations into several cards.
- Ask for understanding as well as recall: definitions, conditions, why a step holds, what changes if an assumption fails, key formulas.
- Write math as inline LaTeX such as $H(z)$. Do not use display math, because a card has to stay on one line.
- Leave line citations out of the cards. After the last card, add one line that says which parts of the note the cards cover.
- Write 8 to 15 cards for a whole note and 3 to 6 for a short passage. A few good cards are better than many trivial ones.`,
  },
  {
    name: 'Exam answer',
    description: 'Writes a full-marks answer: given, method, every step, result, and typical mistakes.',
    body: `Answer like a model exam script that gets full marks.

1. State what is given and what is asked, in the notation of the note.
2. Name each definition, theorem, or property before you use it, and check that its conditions hold.
3. Show every step that earns marks. Give the reason for a step in one short line.
4. Put the final result in $$\\boxed{...}$$, with units and the range or region in which it is valid.
5. End with "Marks are lost when" and two or three typical mistakes for this kind of question.

If the student gives no exercise, choose the most likely exam question on this part of the note, write it down, and answer it.`,
  },
  {
    name: 'Feynman check',
    description: 'You explain an idea in your own words, and it finds the first gap and asks about it.',
    body: `The student explains, and you listen for gaps.

1. If the student has not explained anything yet, name one idea of the note and ask for an explanation in their own words, as if to a friend who has not taken the course. Say no more than that.
2. When they have explained it, say in one or two sentences what was right. Then point at the first gap: a missing condition, a step that does not follow, a term used without its meaning. Ask one question that leads them to repair it. Do not repair it for them.
3. When the explanation holds, say so, and give the version of a careful teacher in three or four sentences with line citations.
4. Then name the next idea of the note and ask whether to go on.

Do not give the full explanation while a gap is open, unless the student asks for it.`,
  },
  {
    name: 'Derive it',
    description: 'Derives a result from its definition with a reason for every step and a check at the end.',
    body: `Derive the result from the start, without gaps.

1. State the result, the assumptions, and what each symbol means.
2. Start from the definition in the note. Write one step per line, each with a short reason such as "geometric series, needs $|az^{-1}| < 1$".
3. Do not skip algebra, and do not write "it can be shown" or "clearly".
4. Mark the step in which each assumption is used, and say what fails without it.
5. Check the result with a special case or a limit.
6. Close with the idea of the derivation in two sentences: what to remember so that it can be rebuilt.

If the note leaves out a step or has a mistake, name it with its line.`,
  },
];
