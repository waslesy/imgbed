---
name: imgbed
description: Upload, find, reference, index, and delete images in the connected personal ImgBed MCP server. Use when the user asks to host a remote image, obtain an original image URL, find a previously uploaded image, maintain image tag aliases, or manage the image library.
---

# Personal ImgBed

Use the connected ImgBed MCP tools as the authoritative image library.

## Upload

- Call `upload_image_from_url` only when the image has a public HTTP/HTTPS URL.
- Never ask the user to convert an image to Base64.
- If no transferable public URL is available, direct the user to the management page.
- The tool returns the stored image ID, name, and original URL.

## Find and reference

- Call `query_images` without `id` to search or page through the lightweight image index.
- The index returns only image IDs, names, and tags.
- Call `query_images` with `id` to obtain the original URL for one exact image.
- Generate Markdown, HTML, or another requested representation from the returned original URL.
- Never guess a stored URL or ID.

## Maintain the semantic index

- Call `maintain_image_index` to associate a canonical tag with equivalent aliases.
- Add aliases only when they express the same useful image-search concept.
- Use `removeAliases` to correct an inaccurate association.

## Delete

- Treat deletion as permanent.
- Call `delete_images` only when the user explicitly identifies the images to delete.
- Ask for confirmation when the request is ambiguous or the selected IDs were inferred from a broad search.
- Report both `deleted` and `missing` results.

## Output

Keep responses concise. Return the original URL, or derive only the representation the user requested.
