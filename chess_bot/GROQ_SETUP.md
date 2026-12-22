# Groq weight generation setup

The chess page is static, so it calls a Cloudflare Worker. The Worker keeps the Groq API key server-side; the browser stores only the public Worker URL.

## Deploy the Worker

1. Revoke the API key that was pasted into chat, then create a replacement in Groq. Do not put the key in this repository or into the website.
2. Check Groq's console for a model available to your account and add its exact ID as `GROQ_MODEL` under `vars` in `groq-worker/wrangler.jsonc`, alongside `ALLOWED_ORIGINS`. For example, replace the placeholder below with the model ID shown in your Groq account:

   ```json
   "GROQ_MODEL": "model-id-from-your-groq-console"
   ```

   The Worker intentionally has no default model, so it will not silently choose one that could be billable.
3. From `chess_bot/groq-worker`, run `npx wrangler@latest login`.
4. Run `npx wrangler@latest secret put GROQ_API_KEY` and paste the replacement key directly into the terminal prompt.
5. Run `npx wrangler@latest deploy` and copy the Worker URL shown by Wrangler.
6. On the chess page, open **Paste AI weight dictionary → Prompts for an AI**, paste the Worker URL, save it, enter your playing-style request, and choose **Generate and apply weights**.

The Worker allows the GitHub Pages origin and local preview origins, validates every returned weight and rate-limits each client IP to five requests per minute per Cloudflare location. The rate limit is not a global quota; monitor Groq usage and confirm your selected model's pricing and limits.

If Wrangler reports that the rate-limit `namespace_id` is already in use, change it in `wrangler.jsonc` to another unique number.
