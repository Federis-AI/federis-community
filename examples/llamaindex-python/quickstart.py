import os

from llama_index.llms.openai import OpenAI

llm = OpenAI(
    model=os.getenv("FEDERIS_MODEL", "federis-secure-mini"),
    api_base=f"{os.getenv('FEDERIS_BASE_URL', 'http://localhost:4000').rstrip('/')}/v1",
    api_key=os.getenv("FEDERIS_API_KEY", "local-demo-key"),
    default_headers={"x-federis-user-id": os.getenv("FEDERIS_USER_ID", "admin-fc28dc13")},
)

if __name__ == "__main__":
    resp = llm.complete("Summarize why fail-closed AI governance matters.")
    print(resp.text)
