#!/usr/bin/env node
import { argv } from "node:process";
import { resolve } from "node:path";
import { closeBrowser, convertPdf } from "./convert.js";
import { isConversionError, type ConversionErrorCode } from "./errors.js";
import { normalizeInput, type ConvertOptions, type PagePreset } from "./options.js";

interface CliOptions {
  input: string;
  outPath: string;
  json: boolean;
  page: PagePreset;
  marginMm?: number;
  reader: boolean;
  javascript: boolean;
  inspect: boolean;
  outline: boolean;
  timeoutMs: number;
  metadata: { title?: string; author?: string; subject?: string; keywords?: string[] };
  privateNetwork: "auto" | "allow" | "deny";
}

const USAGE = `html2pdf <url|file|-> [options]

  --out <path>            output PDF (default: ./<title>.pdf)
  --page <preset>         rm-2 | rm-paper-pro | a4 | letter (default: rm-2)
  --margin <mm>           uniform page margin (default: 10)
  --reader                apply the opt-in reader transform
  --no-js                 disable JavaScript in the page
  --no-outline            skip PDF outline generation
  --timeout <ms>          total budget (default: 45000)
  --title/--author/--subject/--keywords  PDF metadata
  --private-network <mode> entry-host|allow|deny (default: entry-host)
  --json                  machine-readable result on stdout
  --quiet                 write only the PDF path
  -                       read inline HTML from stdin

Exit codes: 0 ok, 2 invalid input, 3 timeout, 4 navigation/network, 5 conversion failure.
`;

const EXIT_CODES: Record<ConversionErrorCode, number> = {
  INVALID_INPUT: 2,
  INPUT_NOT_FOUND: 2,
  UNSUPPORTED_SCHEME: 2,
  BLOCKED_NETWORK: 4,
  NAVIGATION_FAILED: 4,
  HTTP_ERROR: 4,
  TIMEOUT: 3,
  ABORTED: 5,
  PDF_FAILED: 5,
  BROWSER_FAILED: 5,
};

function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = {
    input: "",
    outPath: "",
    json: false,
    page: "rm-2",
    reader: false,
    javascript: true,
    inspect: true,
    outline: true,
    timeoutMs: 45_000,
    metadata: {},
    privateNetwork: "auto",
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    const next = () => {
      const value = args[++i];
      if (value === undefined) throw new Error(`missing value for ${arg}`);
      return value;
    };
    switch (arg) {
      case "-h":
      case "--help":
        process.stdout.write(USAGE);
        process.exit(0);
        break;
      case "--out":
        options.outPath = next();
        break;
      case "--page":
        options.page = next() as PagePreset;
        break;
      case "--margin":
        options.marginMm = Number(next());
        break;
      case "--reader":
        options.reader = true;
        break;
      case "--no-js":
        options.javascript = false;
        break;
      case "--no-outline":
        options.outline = false;
        break;
      case "--no-inspect":
        options.inspect = false;
        break;
      case "--timeout":
        options.timeoutMs = Number(next());
        break;
      case "--title":
        options.metadata.title = next();
        break;
      case "--author":
        options.metadata.author = next();
        break;
      case "--subject":
        options.metadata.subject = next();
        break;
      case "--keywords":
        options.metadata.keywords = next().split(",").map((keyword) => keyword.trim());
        break;
      case "--private-network":
        options.privateNetwork = next() as CliOptions["privateNetwork"];
        break;
      case "--json":
        options.json = true;
        break;
      case "--quiet":
        options.json = false;
        break;
      default:
        if (arg.startsWith("-") && arg !== "-") throw new Error(`unknown option ${arg}`);
        options.input = arg;
    }
  }
  if (!options.input) throw new Error("missing input");
  return options;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  let cli: CliOptions;
  try {
    cli = parseArgs(argv.slice(2));
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n\n${USAGE}`);
    process.exit(2);
  }

  let input: ReturnType<typeof normalizeInput>;
  try {
    input = cli.input === "-" ? { kind: "html", html: await readStdin() } : normalizeInput(cli.input);
  } catch (error) {
    const code = isConversionError(error) ? error.code : "INVALID_INPUT";
    process.stderr.write(`html2pdf: ${code}: ${(error as Error).message}\n`);
    process.exit(EXIT_CODES[code] ?? 2);
  }
  const outPath = resolve(cli.outPath || suggestOutPath(input.kind === "url" ? cli.input : "document"));

  const convertOptions: ConvertOptions = {
    input,
    page: cli.page,
    ...(cli.marginMm === undefined ? {} : { marginMm: cli.marginMm }),
    readerMode: cli.reader,
    javascript: cli.javascript,
    outline: cli.outline,
    inspect: cli.inspect,
    timeouts: { totalMs: cli.timeoutMs },
    ...(cli.privateNetwork === "auto" ? {} : { network: cli.privateNetwork === "allow" ? "allow" : "deny" }),
    ...(Object.keys(cli.metadata).length ? { metadata: cli.metadata } : {}),
  };

  try {
    const result = await convertPdf(convertOptions);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(outPath, result.pdf);
    if (cli.json) {
      const { pdf: _pdf, ...rest } = result;
      process.stdout.write(
        `${JSON.stringify(
          {
            ok: true,
            out: outPath,
            ...rest,
            warnings: rest.warnings.map((warning) => ({ ...warning })),
          },
          null,
          2,
        )}\n`,
      );
    } else {
      process.stdout.write(`${outPath}\n`);
      for (const warning of result.warnings) {
        process.stderr.write(`[${warning.severity}] ${warning.code}: ${warning.message}\n`);
      }
    }
    process.exitCode = 0;
  } catch (error) {
    const code = isConversionError(error) ? error.code : "PDF_FAILED";
    const message = error instanceof Error ? error.message : String(error);
    if (cli.json) {
      process.stdout.write(`${JSON.stringify({ ok: false, code, message }, null, 2)}\n`);
    } else {
      process.stderr.write(`html2pdf: ${code}: ${message}\n`);
    }
    process.exitCode = EXIT_CODES[code] ?? 5;
  } finally {
    await closeBrowser();
  }
}

function suggestOutPath(source: string): string {
  const base = source
    .split(/[?#]/, 1)[0]
    ?.replace(/\/+$/, "")
    .split("/")
    .pop()
    ?.replace(/\.(html?|pdf)$/i, "");
  return `${base && base.length > 0 ? base : "document"}.pdf`;
}

void main();
