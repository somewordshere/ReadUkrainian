// Release 1.16: the words the stories use most show a real translation, with the
// reading the stories use first (0044_common_words.sql and LEADING_READINGS in
// functions/_shared/dictionary.js).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { lookupDictionaryWord } from "../functions/_shared/dictionary.js";
import { analyzeDictionaryCoverage } from "../functions/_shared/dictionary-workflow.js";
import { buildCommonWordsSql } from "../scripts/dictionary/build-common-words.mjs";
import { loadStoryWordFrequency } from "../scripts/lib/dictionary-guards.mjs";
import { seedDatabase } from "../scripts/lib/seed-database.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const MIGRATION = "0044_common_words.sql";
const source = JSON.parse(readFileSync(join(ROOT, "data/dictionary/common-words.json"), "utf8"));
const migrationSql = readFileSync(join(ROOT, "migrations", MIGRATION), "utf8").replaceAll("\r\n", "\n");
const stories = JSON.parse(readFileSync(join(ROOT, "data/content-seed.json"), "utf8"))
  .filter((story) => ["A1", "A2"].includes(story.level) && story.active !== false);

async function shown(db, text, targetLanguage = "en") {
  return (await lookupDictionaryWord(db, { text, targetLanguage })).entries;
}

// What the reader's popup shows of an entry.
const popup = (entry) => entry.translations.slice(0, 3).map((translation) => translation.text);

test("the migration is what the reviewed data builds", () => {
  const { sqlite } = seedDatabase({ before: MIGRATION });
  try {
    assert.equal(migrationSql, buildCommonWordsSql(source, sqlite));
  } finally {
    sqlite.close();
  }
});

test("2026-11-29: no story word shows a bare grammar label as its translation", async () => {
  const { sqlite, db } = seedDatabase();
  try {
    for (const word of loadStoryWordFrequency().keys()) {
      for (const language of ["en", "de", "pl"]) {
        for (const entry of await shown(db, word, language)) {
          for (const { text } of entry.translations) {
            assert.doesNotMatch(text, /^\[[^\]]*\]$/u, `${language}: «${word}»`);
          }
        }
      }
    }
  } finally {
    sqlite.close();
  }
});

test("2026-11-29: the reading the stories use is the first one shown", async () => {
  const before = seedDatabase({ before: MIGRATION });
  const after = seedDatabase();
  try {
    assert.deepEqual(popup((await shown(before.db, "сім'я"))[0]), ["seed", "hemp seed", "sperm"]);
    for (const [word, partOfSpeech, text] of [
      ["на", "preposition", /^on, at, in/],
      ["до", "preposition", /^to, toward/],
      ["за", "preposition", /^for/],
      ["по", "preposition", /^along/],
      ["під", "preposition", /^under/],
      ["перед", "preposition", /in front of/],
      ["після", "preposition", /^after/],
      ["дуже", "adverb", /^very/],
      ["вікна", "noun", /^window/],
      ["ніколи", "adverb", /^never/],
      ["весь", "pronoun", /^all/],
      ["свято", "noun", /holiday/],
      ["сім'я", "noun", /^family/],
      ["сім'ю", "noun", /^family/],
      ["хліб", "noun", /^bread/],
      ["пахне", "verb", /^to smell/],
      ["виходжу", "verb", /^to go out/],
      ["заходить", "verb", /^to come in/],
      ["вітальні", "noun", /^living room/],
      ["ласка", "noun", /^please/],
      ["очі", "noun", /^eye/],
      ["сну", "noun", /^sleep/],
      ["приклад", "noun", /^example/],
      ["кожен", "adjective", /^every/],
    ]) {
      const [first] = await shown(after.db, word);
      assert.equal(first.partOfSpeech, partOfSpeech, `«${word}»`);
      assert.match(first.translations[0].text, text, `«${word}»`);
    }
    // «з мамою»: "with" was the fourth meaning, and the popup shows three.
    assert.ok(popup((await shown(after.db, "з"))[0]).some((text) => text.startsWith("with")));
    // Only the order changes: the other readings are still there.
    assert.ok((await shown(after.db, "на")).some((entry) => entry.partOfSpeech === "interjection"));
  } finally {
    before.sqlite.close();
    after.sqlite.close();
  }
});

test("letters of the alphabet stay last and a story's preferred meaning stays first", async () => {
  const { sqlite, db } = seedDatabase();
  try {
    for (const word of ["о", "я", "в", "і"]) {
      assert.equal((await shown(db, word)).at(-1).partOfSpeech, "character", `«${word}»`);
    }
    const storyId = sqlite.prepare("SELECT id FROM texts LIMIT 1").get().id;
    const senseId = sqlite.prepare(`SELECT s.id FROM dictionary_senses s JOIN dictionary_lexemes l ON l.id = s.lexeme_id
      WHERE l.normalized_lemma = 'під' AND l.part_of_speech = 'noun' LIMIT 1`).get().id;
    sqlite.prepare("INSERT INTO story_dictionary_preferences (story_id, normalized_form, target_language, sense_id, selected_by_email, selected_at) VALUES (?, 'під', 'en', ?, 'editor@example.com', '2026-11-29')").run(storyId, senseId);
    const { entries } = await lookupDictionaryWord(db, { text: "під", targetLanguage: "en", storyId });
    assert.equal(entries[0].partOfSpeech, "noun");
  } finally {
    sqlite.close();
  }
});

test("every added German and Polish word is found, through a word form the stories use", async () => {
  const { sqlite, db } = seedDatabase();
  try {
    const forms = sqlite.prepare(`SELECT DISTINCT form.normalized_form AS form FROM dictionary_forms AS form
      JOIN dictionary_lexemes AS lexeme ON lexeme.id = form.lexeme_id WHERE lexeme.normalized_lemma = ?`);
    for (const [language, entries] of Object.entries(source.additions)) {
      for (const [lemma, partOfSpeech, translations] of entries) {
        let entry;
        for (const { form } of forms.all(lemma.toLowerCase())) {
          entry = (await shown(db, form, language)).find((item) => item.lemma === lemma && item.partOfSpeech === partOfSpeech);
          if (entry) break;
        }
        assert.ok(entry, `${language}: no word form leads to «${lemma}» (${partOfSpeech})`);
        for (const text of translations) assert.ok(entry.translations.some((item) => item.text === text), `${language}: «${lemma}» ${text}`);
      }
    }
    for (const [word, language, text] of [
      ["на", "de", /^auf, an/], ["не", "de", /^nicht$/], ["моєї", "de", /^mein/], ["каже", "de", /^sagen$/],
      ["цього", "de", /^dieser/], ["квітами", "de", /^Blume/], ["вже", "de", /^schon/], ["дивлюся", "de", /^schauen/],
      ["потім", "pl", /^potem/], ["ставить", "pl", /^stawiać$/], ["кожній", "pl", /^każdy$/], ["о", "pl", /^o /],
    ]) {
      const texts = (await shown(db, word, language)).flatMap((entry) => entry.translations.map((item) => item.text));
      assert.ok(texts.some((item) => text.test(item)), `${language}: «${word}» shows ${texts.join(", ") || "nothing"}`);
    }
  } finally {
    sqlite.close();
  }
});

test("nothing is deleted, no covered word loses its translation, and German reaches most of the text", async () => {
  const before = seedDatabase({ before: MIGRATION });
  const after = seedDatabase();
  try {
    for (const table of ["dictionary_lexemes", "dictionary_forms", "dictionary_senses", "dictionary_translations"]) {
      const count = ({ sqlite }) => sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
      assert.ok(count(after) >= count(before), table);
    }
    const frequency = loadStoryWordFrequency();
    const total = [...frequency.values()].reduce((sum, uses) => sum + uses, 0);
    const paragraphs = stories.flatMap((story) => story.paragraphs);
    for (const [language, share] of [["en", 100], ["de", 78], ["pl", 93]]) {
      const was = new Set((await analyzeDictionaryCoverage(before.db, paragraphs, { targetLanguage: language })).missing.map((item) => item.word));
      const { missing } = await analyzeDictionaryCoverage(after.db, paragraphs, { targetLanguage: language });
      assert.deepEqual(missing.map((item) => item.word).filter((word) => !was.has(word)), [], language);
      const missed = missing.reduce((sum, item) => sum + (frequency.get(item.word) || 0), 0);
      assert.ok(100 * (1 - missed / total) >= share, `${language}: ${(100 * (1 - missed / total)).toFixed(1)}% of running words`);
    }
    assert.deepEqual(after.sqlite.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    before.sqlite.close();
    after.sqlite.close();
  }
});

test("applying the migration twice changes nothing", () => {
  const { sqlite } = seedDatabase();
  try {
    const rows = () => sqlite.prepare("SELECT * FROM dictionary_translations ORDER BY sense_id, target_language, translation_order").all();
    const once = rows();
    sqlite.exec(migrationSql);
    assert.deepEqual(rows(), once);
  } finally {
    sqlite.close();
  }
});

test("the builder reads the meaning under a nested label and drops a label that stands alone", () => {
  const directory = mkdtempSync(join(tmpdir(), "readukrainian-labels-"));
  try {
    const input = join(directory, "source.jsonl");
    const output = join(directory, "seed.sql");
    writeFileSync(input, `${JSON.stringify({
      lang: "Ukrainian", lang_code: "uk", word: "на", pos: "prep",
      senses: [
        { id: "test-na-1", glosses: ["[with locative]", "on, at"] },
        { id: "test-na-2", glosses: ["[with accusative]"] },
        { id: "test-na-3", glosses: ["for"] },
      ],
      forms: [{ form: "на", tags: ["canonical"] }],
    })}\n`);
    execFileSync(process.execPath, [
      join(ROOT, "scripts/dictionary/build-dictionary-seed.mjs"),
      "--source", input, "--revision", "2026-11-29", "--target", "en", "--scope", "story", "--output", output,
    ], { cwd: ROOT, stdio: "pipe" });
    const sql = readFileSync(output, "utf8");
    assert.match(sql, /'on, at'/);
    assert.match(sql, /'for'/);
    assert.doesNotMatch(sql, /\[with/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
