import os

from crewai import Agent, Crew, Task
from langchain_openai import ChatOpenAI

llm = ChatOpenAI(
    base_url=f"{os.getenv('FEDERIS_BASE_URL', 'http://localhost:4000').rstrip('/')}/v1",
    api_key=os.getenv("FEDERIS_API_KEY", "local-demo-key"),
    model=os.getenv("FEDERIS_MODEL", "federis-secure-mini"),
    default_headers={"x-federis-user-id": os.getenv("FEDERIS_USER_ID", "admin-fc28dc13")},
)

reviewer = Agent(
    role="AI Governance Reviewer",
    goal="Verify prompts comply with enterprise data sovereignty.",
    backstory="Security-first architect.",
    llm=llm,
)

task = Task(
    description="List three benefits of hash-chained AI audit logs.",
    expected_output="Three concise bullet points.",
    agent=reviewer,
)

if __name__ == "__main__":
    result = Crew(agents=[reviewer], tasks=[task]).kickoff()
    print(result)
