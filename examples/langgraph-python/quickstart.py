import os
from typing import TypedDict

import httpx
from langchain_openai import ChatOpenAI
from langgraph.graph import END, START, StateGraph


class AgentState(TypedDict):
    question: str
    answer: str


BASE_URL = os.getenv("FEDERIS_BASE_URL", "http://localhost:4000").rstrip("/").removesuffix("/v1")
API_KEY = os.getenv("FEDERIS_API_KEY", "local-demo-key")
USER_ID = os.getenv("FEDERIS_USER_ID", "admin-fc28dc13")
MODEL = os.getenv("FEDERIS_MODEL", "federis-secure-mini")

llm = ChatOpenAI(
    base_url=f"{BASE_URL}/v1",
    api_key=API_KEY,
    model=MODEL,
    default_headers={"x-federis-user-id": USER_ID},
)


def answer_node(state: AgentState) -> AgentState:
    try:
        response = llm.invoke(state["question"])
        return {"question": state["question"], "answer": str(response.content)}
    except Exception as exc:
        return {"question": state["question"], "answer": f"[Governed block/error]: {exc}"}


graph = StateGraph(AgentState)
graph.add_node("answer", answer_node)
graph.add_edge(START, "answer")
graph.add_edge("answer", END)
app = graph.compile()

if __name__ == "__main__":
    result = app.invoke({"question": "What is a hash-chained audit ledger?", "answer": ""})
    print("Answer:", result["answer"])

    audit_resp = httpx.get(
        f"{BASE_URL}/api/audit",
        params={"limit": "1"},
        headers={"Authorization": f"Bearer {API_KEY}", "x-federis-user-id": USER_ID},
        timeout=10.0,
    )
    if audit_resp.is_success:
        print("Latest audit verification:", audit_resp.json().get("verification"))
