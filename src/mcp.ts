import type { Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import * as z from 'zod/v4';
import type { ImageService } from './image-service.js';

const indexImageOutput = {
  id: z.string(),
  name: z.string(),
  tags: z.array(z.string()),
};

const detailImageOutput = {
  ...indexImageOutput,
  url: z.string(),
};

const uploadedImageOutput = {
  id: z.string(),
  name: z.string(),
  url: z.string(),
};

const albumOutput = {
  id: z.string(),
  name: z.string(),
  description: z.string(),
  createdAt: z.string(),
  count: z.number(),
};

function result<T extends object>(structuredContent: T) {
  const payload = structuredContent as Record<string, unknown>;
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function toolError(code: string, details: Record<string, unknown>) {
  const error = { code, ...details };
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(error) }],
    isError: true as const,
  };
}

export function createMcpServer(imageService: ImageService, baseUrl: string): McpServer {
  const server = new McpServer(
    { name: 'personal-imgbed', version: '2.2.0' },
    {
      instructions:
        '个人图床。工具只返回事实数据；需要 Markdown、HTML 或其他表示形式时，根据返回的原图 URL 生成。永久删除图片或相册前，确认用户已明确指定目标。',
    },
  );

  server.registerTool(
    'upload_image_from_url',
    {
      title: '从 URL 上传图片',
      description:
        '下载公开的 HTTP/HTTPS 图片并保存到个人图床。仅接受 URL，不要要求用户提供 Base64。返回图片 ID、名称和原图 URL。',
      inputSchema: {
        url: z.url().describe('可公开访问的 HTTP/HTTPS 图片 URL'),
        filename: z.string().max(200).optional().describe('可选的图片名称'),
      },
      outputSchema: { image: z.object(uploadedImageOutput) },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ url, filename }) => {
      const image = await imageService.addFromUrl(url, filename, baseUrl);
      return result({ image: { id: image.id, name: image.name, url: image.url } });
    },
  );

  server.registerTool(
    'query_images',
    {
      title: '查询图片',
      description:
        'id 可选。传入 id 时精准返回该图片的 ID、名称、原图 URL 和标签；省略 id 时分页查询轻量索引，query 会模糊匹配图片名称、标签及 AI 维护的标签别名。',
      inputSchema: {
        id: z.string().min(16).max(64).optional(),
        query: z.string().max(200).optional(),
        page: z.number().int().min(1).default(1),
        pageSize: z.number().int().min(1).max(100).default(20),
      },
      outputSchema: {
        image: z.object(detailImageOutput).optional(),
        items: z.array(z.object(indexImageOutput)).optional(),
        page: z.number().optional(),
        pageSize: z.number().optional(),
        total: z.number().optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ id, query, page, pageSize }) => {
      if (id) {
        const image = imageService.getMcpImage(id, baseUrl);
        return image ? result({ image }) : toolError('image_not_found', { id });
      }
      return result(imageService.listMcpIndex({ query, page, pageSize }));
    },
  );

  server.registerTool(
    'maintain_image_index',
    {
      title: '维护图片语义索引',
      description:
        '维护规范标签与同义别名的长期索引。aliases 会合并并自动去重；removeAliases 用于移除错误别名。query_images 会使用该索引扩展标签搜索。',
      inputSchema: {
        tag: z.string().min(1).max(40).describe('规范标签'),
        aliases: z.array(z.string().min(1).max(40)).max(50).default([]),
        removeAliases: z.array(z.string().min(1).max(40)).max(50).default([]),
      },
      outputSchema: {
        tag: z.string(),
        aliases: z.array(z.string()),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ tag, aliases, removeAliases }) =>
      result(imageService.maintainImageIndex(tag, aliases, removeAliases)),
  );

  server.registerTool(
    'manage_albums',
    {
      title: '管理相册',
      description:
        '使用 action 管理相册：list 查询相册；create 创建相册；update 编辑名称或描述；delete 删除相册。update、delete 需要相册 ID，delete 仅在用户明确要求时调用。',
      inputSchema: {
        action: z
          .enum(['list', 'create', 'update', 'delete'])
          .describe('要执行的动作：list、create、update 或 delete'),
        id: z.string().min(16).max(64).optional().describe('update 或 delete 所需的相册 ID'),
        name: z.string().min(1).max(60).optional().describe('create 所需或 update 可选的相册名称'),
        description: z.string().max(500).optional().describe('create 或 update 可选的相册描述'),
      },
      outputSchema: {
        albums: z.array(z.object(albumOutput)).optional(),
        album: z.object(albumOutput).optional(),
        deleted: z.string().optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ action, id, name, description }) => {
      if (action === 'list') return result({ albums: imageService.listAlbums() });
      if (action === 'create') {
        if (!name?.trim()) {
          return toolError('invalid_album_name', {
            action,
            message: 'create 需要非空 name',
          });
        }
        return result({ album: imageService.createAlbum(name, description) });
      }
      if (!id) {
        return toolError('missing_album_id', {
          action,
          message: `${action} 需要相册 id`,
        });
      }
      if (action === 'update') {
        if (name === undefined && description === undefined) {
          return toolError('empty_album_update', {
            action,
            id,
            message: 'update 至少需要 name 或 description',
          });
        }
        return result({
          album: imageService.updateAlbum(id, {
            ...(name !== undefined ? { name } : {}),
            ...(description !== undefined ? { description } : {}),
          }),
        });
      }
      imageService.deleteAlbum(id);
      return result({ deleted: id });
    },
  );

  server.registerTool(
    'delete_images',
    {
      title: '永久删除图片',
      description: '永久删除一张或多张图片及其服务器文件。仅在用户明确要求时调用。',
      inputSchema: {
        ids: z.array(z.string().min(16).max(64)).min(1).max(100),
      },
      outputSchema: {
        deleted: z.array(z.string()),
        missing: z.array(z.string()),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ ids }) => result(await imageService.remove(ids)),
  );

  return server;
}

export async function handleMcpRequest(
  req: Request,
  res: Response,
  imageService: ImageService,
  baseUrl: string,
): Promise<void> {
  const server = createMcpServer(imageService, baseUrl);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } finally {
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
  }
}
