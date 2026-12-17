import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { readWorkspaceFile, writeWorkspaceFile } from './workspace.mjs';

const result = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

const main = async () => {
  const manifestFile = process.argv[2];
  if (!manifestFile) throw new Error('A task-owned workspace manifest is required');
  const manifest = () => readFile(manifestFile, 'utf8').then(JSON.parse);
  const server = new McpServer({ name: 'local-workspace', version: '1.0.0' });
  const execute = (operation) => async (input) => {
    try {
      return result(await operation(await manifest(), input));
    } catch (error) {
      return { ...result({ error: error.message }), isError: true };
    }
  };
  server.tool(
    'list_files',
    "List the selected repository's source files. The CLI directory is not this repository.",
    {},
    execute((task) => ({
      files: [...new Set([...task.sourceFiles, ...(task.approvedFiles ?? [])])],
    })),
  );
  server.tool(
    'read_file',
    'Read one source file and its current SHA-256 for a later conditional write.',
    { filename: z.string() },
    execute((task, { filename }) => readWorkspaceFile(task, filename)),
  );
  server.tool(
    'write_file',
    'Write only a file named in the human-approved plan. Supply the hash from read_file, or null for a new file.',
    { filename: z.string(), content: z.string(), expectedSha256: z.string().nullable() },
    execute(writeWorkspaceFile),
  );
  await server.connect(new StdioServerTransport());
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
