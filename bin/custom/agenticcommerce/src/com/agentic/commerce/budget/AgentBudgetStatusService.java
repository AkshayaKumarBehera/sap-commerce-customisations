package com.agentic.commerce.budget;

import com.agentic.commerce.budget.data.AgentCostCenterBudgetData;

import java.util.List;


/**
 * How much of each cost centre's budget is left, for the signed-in user (B2B buyers). Declared here, in the shared
 * extension, so the agent OCC endpoint can use it without depending on B2B; the implementation lives in
 * agenticcommerceb2b. Sites without B2B have no implementation, and users without a B2B unit get an empty list.
 */
public interface AgentBudgetStatusService
{
	/**
	 * The active cost centres the current user can see (Commerce's B2B search restrictions apply), each with its
	 * current budgets, what has been booked against it in the budget period and what's left: the same figures the
	 * approval process compares an order against.
	 */
	List<AgentCostCenterBudgetData> getBudgetStatusForCurrentUser();
}
