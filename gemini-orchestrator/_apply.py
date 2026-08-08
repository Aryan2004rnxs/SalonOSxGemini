import asyncio, os, sys

async def main(sql_path):
    import asyncpg
    env = {}
    with open(os.path.join(os.path.dirname(__file__), "..", ".env")) as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            env[k] = v
    conn = await asyncpg.connect(env["CONNECTION_STRING"], statement_cache_size=0, timeout=30)
    try:
        with open(sql_path, encoding="utf-8") as f:
            sql = f.read()
        try:
            await conn.execute(sql)
            print(f"APPLIED OK: {sql_path}")
        except Exception as e:
            print(f"APPLY FAILED: {type(e).__name__}: {e}")
            raise
    finally:
        await conn.close()

asyncio.run(main(sys.argv[1]))
