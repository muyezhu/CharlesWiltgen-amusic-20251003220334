import {
  assert,
  assertEquals,
  assertExists,
  assertNotEquals,
  assertStringIncludes,
} from "std/assert/mod.ts";
import { basename, dirname, extname, join, resolve } from "std/path/mod.ts";
import { copy, ensureDir, exists } from "std/fs/mod.ts";

const AMUSIC_SCRIPT_PATH = join(Deno.cwd(), "src", "amusic.ts");

const SCRIPT_DIR = dirname(import.meta.url);
const ORIGINAL_SAMPLE_FILES_DIR = resolve(
  new URL(SCRIPT_DIR).pathname,
  "sample_audio_files",
);
const TEST_RUN_BASE_DIR = resolve("./test_run_files"); // Base for temp test files

// Selected sample files for testing
const SAMPLE_MP3 = "mp3_sample_512kb.mp3";
const SAMPLE_FLAC = "flac_sample_3mb.flac";
const SAMPLE_OGG = "ogg_sample_512kb.ogg"; // For variety

interface AmusicRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

// Helper to create a unique temporary directory for each test run
async function createTestRunDir(testName: string): Promise<string> {
  const dirPath = join(TEST_RUN_BASE_DIR, testName);
  await ensureDir(dirPath);
  return dirPath;
}

// Helper to copy sample files to the temporary test run directory
async function setupTestFiles(
  testRunDir: string,
  fileNames: string[],
): Promise<string[]> {
  const copiedFilePaths: string[] = [];
  for (const fileName of fileNames) {
    const sourcePath = join(ORIGINAL_SAMPLE_FILES_DIR, fileName);
    const destPath = join(testRunDir, fileName);
    if (!await exists(sourcePath, { isFile: true })) {
      throw new Error(
        `Source sample file not found: ${sourcePath}. Ensure sample files are present.`,
      );
    }
    await copy(sourcePath, destPath, { overwrite: true });
    copiedFilePaths.push(destPath);
  }
  return copiedFilePaths;
}

// Helper to clean up the temporary test run directory
async function cleanupTestDir(testRunDir: string): Promise<void> {
  if (await exists(testRunDir, { isDirectory: true })) {
    await Deno.remove(testRunDir, { recursive: true });
  }
}

// Helper to run the amusic.ts script
async function runAmusicScript(
  args: string[],
  cwd: string,
  env?: Record<string, string>,
): Promise<AmusicRunResult> {
  const scriptPath = resolve(AMUSIC_SCRIPT_PATH); // Ensure absolute path to script
  const command = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--allow-read", // For reading audio files, script itself
      "--allow-write", // For writing tags, creating temp files by ffmpeg/fpcalc
      "--allow-run", // For fpcalc, ffmpeg, ffprobe
      "--allow-env", // For Deno.makeTempDir, and potentially other env vars
      scriptPath,
      ...args,
    ],
    cwd: cwd, // Critical: run the script from the directory containing the files
    stdout: "piped",
    stderr: "piped",
    env: env,
  });
  const { code, stdout, stderr } = await command.output();
  return {
    code,
    stdout: new TextDecoder().decode(stdout),
    stderr: new TextDecoder().decode(stderr),
  };
}

// Helper to get a specific metadata tag using ffprobe
async function getSpecificTag(
  filePath: string,
  tagName: string,
): Promise<string | null> {
  const command = new Deno.Command("ffprobe", {
    args: [
      "-v",
      "quiet",
      "-show_entries",
      `format_tags=${tagName}`,
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      filePath,
    ],
    stdout: "piped",
    stderr: "piped",
  });
  const { code, stdout, stderr } = await command.output();

  if (code !== 0) {
    const errorOutput = new TextDecoder().decode(stderr).trim();
    if (
      errorOutput && !errorOutput.includes("does not contain any stream") &&
      !errorOutput.includes(filePath)
    ) {
      console.warn(
        `  ffprobe warning for ${filePath} checking tag ${tagName}: ${
          errorOutput.split("\n")[0]
        }`,
      );
    }
    return null;
  }
  const outputText = new TextDecoder().decode(stdout).trim();
  return outputText.length > 0 ? outputText : null;
}

const getAcousticIDFingerprintTag = (filePath: string) =>
  getSpecificTag(filePath, "ACOUSTID_FINGERPRINT");

// Helper to manually add dummy tags for testing purposes
async function addDummyTags(filePath: string): Promise<void> {
  const fileExt = extname(filePath);
  const tempFilePath = `${filePath}.tmp${fileExt}`;

  // Use -y to automatically overwrite the temp file if it exists
  const command = new Deno.Command("ffmpeg", {
    args: [
      "-y",
      "-i",
      filePath,
      "-c",
      "copy",
      "-metadata",
      "ACOUSTID_ID=dummytag-id-123",
      "-metadata",
      "ACOUSTID_FINGERPRINT=dummytag-fp-456",
      tempFilePath,
    ],
    stdout: "piped",
    stderr: "piped",
  });
  const { code, stderr } = await command.output();

  if (code !== 0) {
    throw new Error(
      `Failed to add dummy tags: ${new TextDecoder().decode(stderr)}`,
    );
  }

  await Deno.rename(tempFilePath, filePath);
}

// --- Test Suite ---
Deno.test("amusic.ts Integration Tests (Actual Audio Files)", async (t) => {
  let currentTestDir: string;

  await t.step("Basic Fingerprinting: Process a clean MP3 file", async () => {
    currentTestDir = await createTestRunDir("basic_fingerprinting_mp3");
    const [mp3ToTest] = await setupTestFiles(currentTestDir, [SAMPLE_MP3]);
    const mp3BaseName = basename(mp3ToTest);

    // 1. Ensure file initially has no fingerprint (or handle if it might)
    const initialTag = await getAcousticIDFingerprintTag(mp3ToTest);
    if (initialTag) {
      console.warn(
        `  Warning: Sample file ${mp3BaseName} already had an ACOUSTID_FINGERPRINT. Test will proceed assuming overwrite is fine.`,
      );
    }

    // 2. Run amusic.ts on the file
    // Pass only the basename as CWD is currentTestDir
    const result = await runAmusicScript(
      ["--api-key", "testkey", mp3BaseName],
      currentTestDir,
    );

    // 3. Assertions
    assertEquals(
      result.code,
      0, // The script should still exit 0 on lookup failure
      "Script should exit successfully even on lookup failure.",
    );
    assertStringIncludes(result.stdout, `Processing file: ${mp3BaseName}`);
    assertStringIncludes(
      result.stdout,
      "ACTION: Generating AcoustID fingerprint...",
    );
    assertStringIncludes(
      result.stdout,
      "ERROR: AcoustID API lookup failed.",
    );

    const finalTag = await getAcousticIDFingerprintTag(mp3ToTest);
    assertEquals(
      finalTag,
      null,
      "ACOUSTID_FINGERPRINT tag should NOT be present after failed processing.",
    );

    await cleanupTestDir(currentTestDir);
  });

  await t.step("Skip Existing Fingerprint (No --force): MP3 file", async () => {
    currentTestDir = await createTestRunDir("skip_existing_mp3");
    const [mp3ToTest] = await setupTestFiles(currentTestDir, [SAMPLE_MP3]);
    const mp3BaseName = basename(mp3ToTest);

    // 1. Add dummy tags to the file
    await addDummyTags(mp3ToTest);
    const firstFingerprint = await getAcousticIDFingerprintTag(mp3ToTest);
    assertExists(
      firstFingerprint,
      "Dummy fingerprint not added before test.",
    );

    // 2. Run amusic.ts again without --force, it should skip.
    const runResult = await runAmusicScript(
      ["--api-key", "testkey", mp3BaseName],
      currentTestDir,
    );

    // 3. Assertions
    assertEquals(
      runResult.code,
      0,
      "Script should exit successfully when skipping.",
    );
    assertStringIncludes(runResult.stdout, `Processing file: ${mp3BaseName}`);
    assertStringIncludes(
      runResult.stdout,
      "INFO: File already has AcoustID tags. Skipping (use --force to overwrite).",
    );

    const secondFingerprint = await getAcousticIDFingerprintTag(mp3ToTest);
    assertEquals(
      secondFingerprint,
      firstFingerprint,
      "Fingerprint should remain unchanged after skipping.",
    );

    await cleanupTestDir(currentTestDir);
  });

  await t.step(
    "Force Overwrite Existing Fingerprint (--force): FLAC file",
    async () => {
      currentTestDir = await createTestRunDir("force_overwrite_flac");
      const [flacToTest] = await setupTestFiles(currentTestDir, [SAMPLE_FLAC]);
      const flacBaseName = basename(flacToTest);

      // 1. Add dummy tags to the file
      await addDummyTags(flacToTest);
      const firstFingerprint = await getAcousticIDFingerprintTag(flacToTest);
      assertExists(
        firstFingerprint,
        "Dummy fingerprint not added before force test.",
      );

      // 2. Run amusic.ts again with --force. It should attempt to overwrite but fail on API lookup.
      const runResult = await runAmusicScript(
        ["--force", "--api-key", "testkey", flacBaseName],
        currentTestDir,
      );

      // 3. Assertions
      assertEquals(
        runResult.code,
        0,
        "Script should exit successfully even on API failure.",
      );
      assertStringIncludes(
        runResult.stdout,
        `Processing file: ${flacBaseName}`,
      );
      assertStringIncludes(
        runResult.stdout,
        "INFO: File already has AcoustID tags. --force option provided, proceeding to overwrite.",
      );
      assertStringIncludes(
        runResult.stdout,
        "ACTION: Generating AcoustID fingerprint...",
      );
      assertStringIncludes(
        runResult.stdout,
        "ERROR: AcoustID API lookup failed.",
      );

      // 4. Verify the original dummy tags were not removed
      const secondFingerprint = await getAcousticIDFingerprintTag(flacToTest);
      assertEquals(
        secondFingerprint,
        firstFingerprint,
        "Fingerprint should be unchanged after failed overwrite.",
      );

      await cleanupTestDir(currentTestDir);
    },
  );

  await t.step("File Not Found", async () => {
    currentTestDir = await createTestRunDir("file_not_found");
    const nonExistentFileName = "non_existent_file.mp3";

    // Run amusic.ts, expecting it to handle the non-existent file path
    // CWD is currentTestDir, so nonExistentFileName is relative to it.
    const result = await runAmusicScript(
      ["--api-key", "testkey", nonExistentFileName],
      currentTestDir,
    );

    // Assertions
    // The script currently logs an error per file and doesn't set a non-zero exit code overall
    // if other files (if any) were processed successfully.
    // For a single non-existent file, the behavior of amusic.ts might be to still exit 0.
    // We primarily care that the error is logged.
    assertStringIncludes(
      result.stderr,
      `Error: File not found at "${nonExistentFileName}".`,
    );
    // if (result.code === 0) {
    //   console.warn("  NOTE: amusic.ts exited with code 0 even for a single non-existent file.");
    // }

    await cleanupTestDir(currentTestDir);
  });

  await t.step(
    "Processing Multiple Files (MP3 clean, FLAC pre-tagged)",
    async () => {
      currentTestDir = await createTestRunDir("multiple_files");
      const [mp3File, flacFile] = await setupTestFiles(currentTestDir, [
        SAMPLE_MP3,
        SAMPLE_FLAC,
      ]);
      const mp3BaseName = basename(mp3File);
      const flacBaseName = basename(flacFile);

      // 1. Pre-tag the FLAC file with dummy tags
      await addDummyTags(flacFile);
      const flacInitialTag = await getAcousticIDFingerprintTag(flacFile);
      assertExists(flacInitialTag, "Dummy FLAC initial tag not added.");

      // 2. Ensure MP3 file is clean
      const mp3InitialTag = await getAcousticIDFingerprintTag(mp3File);
      assert(mp3InitialTag === null, "MP3 file was not clean before test.");

      // 3. Run amusic.ts on both files
      const mainResult = await runAmusicScript(
        ["--api-key", "testkey", mp3BaseName, flacBaseName],
        currentTestDir,
      );
      assertEquals(
        mainResult.code,
        0,
        "Main script run for multiple files should exit 0.",
      );

      // 4. Assertions for MP3 (should fail API lookup)
      assertStringIncludes(
        mainResult.stdout,
        `Processing file: ${mp3BaseName}`,
      );
      assertStringIncludes(
        mainResult.stdout,
        "ERROR: AcoustID API lookup failed.",
      );
      const mp3FinalTag = await getAcousticIDFingerprintTag(mp3File);
      assertEquals(
        mp3FinalTag,
        null,
        "MP3 file should NOT have a fingerprint after multi-file run with failed API lookup.",
      );

      // 5. Assertions for FLAC (should be skipped)
      assertStringIncludes(
        mainResult.stdout,
        `Processing file: ${flacBaseName}`,
      );
      assertStringIncludes(
        mainResult.stdout,
        "INFO: File already has AcoustID tags. Skipping (use --force to overwrite).",
      );
      const flacFinalTag = await getAcousticIDFingerprintTag(flacFile);
      assertEquals(
        flacFinalTag,
        flacInitialTag,
        "FLAC file's fingerprint should be unchanged.",
      );

      await cleanupTestDir(currentTestDir);
    },
  );

  // Final cleanup of the base test_run_files directory if it's empty or for overall cleanup
  // This is more of a global cleanup. Individual test steps clean their own subdirs.
  // Deno.test should ideally run in isolation, but just in case.
  // await Deno.remove(TEST_RUN_BASE_DIR, { recursive: true }).catch(() => {});
  await t.step("--view option: View tags on a tagged file", async () => {
    currentTestDir = await createTestRunDir("view_tagged_file");
    const [mp3ToTest] = await setupTestFiles(currentTestDir, [SAMPLE_MP3]);
    const mp3BaseName = basename(mp3ToTest);
    // 1. Tag the file with dummy tags
    await addDummyTags(mp3ToTest);
    const idTag = await getSpecificTag(mp3ToTest, "ACOUSTID_ID");
    const fpTag = await getSpecificTag(mp3ToTest, "ACOUSTID_FINGERPRINT");
    assertExists(idTag, "Dummy ACOUSTID_ID should have been written.");
    assertExists(fpTag, "Dummy ACOUSTID_FINGERPRINT should have been written.");

    // 2. Run with --view
    const viewResult = await runAmusicScript(
      ["--view", mp3BaseName],
      currentTestDir,
    );

    // 3. Assertions
    assertEquals(viewResult.code, 0, "View command should exit successfully.");
    assertStringIncludes(
      viewResult.stdout,
      `File: ${mp3BaseName}`,
      "Should show file header.",
    );
    assertStringIncludes(
      viewResult.stdout,
      `ACOUSTID_ID: ${idTag}`,
      "Should display the correct AcoustID.",
    );
    assertStringIncludes(
      viewResult.stdout,
      `ACOUSTID_FINGERPRINT: ${fpTag}`,
      "Should display the correct fingerprint.",
    );

    await cleanupTestDir(currentTestDir);
  });

  await t.step("--view option: No tags on a clean file", async () => {
    currentTestDir = await createTestRunDir("view_clean_file");
    const [mp3ToTest] = await setupTestFiles(currentTestDir, [SAMPLE_MP3]);
    const mp3BaseName = basename(mp3ToTest);

    // 1. Run with --view
    const viewResult = await runAmusicScript(
      ["--view", mp3BaseName],
      currentTestDir,
    );

    // 2. Assertions
    assertEquals(viewResult.code, 0, "View command should exit successfully.");
    assertStringIncludes(
      viewResult.stdout,
      `File: ${mp3BaseName}`,
      "Should show file header.",
    );
    assertStringIncludes(
      viewResult.stdout,
      "No AcoustID tags found.",
      "Should indicate no tags were found.",
    );

    await cleanupTestDir(currentTestDir);
  });

  await t.step("--test option: Dry run without writing tags", async () => {
    currentTestDir = await createTestRunDir("test_dry_run");
    const [mp3ToTest] = await setupTestFiles(currentTestDir, [SAMPLE_MP3]);
    const mp3BaseName = basename(mp3ToTest);

    // 1. Ensure file is clean
    const initialIdTag = await getSpecificTag(mp3ToTest, "ACOUSTID_ID");
    assert(initialIdTag === null, "File should be clean before --test run.");

    // 2. Run with --test (no API key needed)
    const testResult = await runAmusicScript(
      ["--test", mp3BaseName],
      currentTestDir,
    );

    // 3. Assertions
    assertEquals(testResult.code, 0, "Test command should exit successfully.");
    assertStringIncludes(
      testResult.stdout,
      "TEST MODE: Fingerprint generated.",
      "Should show test mode output.",
    );
    assertStringIncludes(
      testResult.stdout,
      "Full fingerprint:",
      "Should print the generated fingerprint.",
    );

    // 4. Verify no tags were written
    const finalIdTag = await getSpecificTag(mp3ToTest, "ACOUSTID_ID");
    assert(
      finalIdTag === null,
      "ACOUSTID_ID tag should NOT be written in test mode.",
    );
    const finalFpTag = await getSpecificTag(
      mp3ToTest,
      "ACOUSTID_FINGERPRINT",
    );
    assert(
      finalFpTag === null,
      "ACOUSTID_FINGERPRINT tag should NOT be written in test mode.",
    );

    await cleanupTestDir(currentTestDir);
  });
});
