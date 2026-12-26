import os
from typing import TypedDict

from langchain_openai import ChatOpenAI
from langgraph.graph import END, START, StateGraph


class AgentState(TypedDict):
    question: str
    answer: str


llm = ChatOpenAI(
    base_url=os.getenv("FEDERIS_BASE_URL", "http://localhost:4000/v1"),
    api_key=os.getenv("FEDERIS_API_KEY", "demo-key"),
    model=os.getenv("FEDERIS_MODEL", "llama3.2:3b"),
)


def answer_node(state: AgentState) -> AgentState:
    response = llm.invoke(state["question"])
    return {"question": state["question"], "answer": str(response.content)}


graph = StateGraph(AgentState)
graph.add_node("answer", answer_node)
graph.add_edge(START, "answer")
graph.add_edge("answer", END)
app = graph.compile()

if __name__ == "__main__":
    result = app.invoke({"question": "What is a hash-chained audit ledger?", "answer": ""})
    print(result["answer"])
