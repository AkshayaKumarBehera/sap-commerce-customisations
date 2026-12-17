package com.agentic.commerce.b2b.budget;

import com.agentic.commerce.budget.AgentBudgetStatusService;
import com.agentic.commerce.budget.data.AgentBudgetData;
import com.agentic.commerce.budget.data.AgentCostCenterBudgetData;
import de.hybris.platform.b2b.model.B2BBudgetModel;
import de.hybris.platform.b2b.model.B2BCostCenterModel;
import de.hybris.platform.b2b.model.B2BCustomerModel;
import de.hybris.platform.b2b.services.B2BBudgetService;
import de.hybris.platform.b2b.services.B2BCostCenterService;
import de.hybris.platform.servicelayer.user.UserService;
import de.hybris.platform.util.StandardDateRange;

import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;


/**
 * Budget status from Commerce's own B2B services, computed the way the approval process does
 * (DefaultB2BBudgetExceededEvaluationStrategy): a cost centre's budget is the sum of its current budgets, and what's
 * spent is everything booked against it in the period of those budgets (B2BCostCenterService#getTotalCost). So
 * "remaining" is exactly the headroom before an order needs approval for exceeding the budget.
 */
public class DefaultAgentBudgetStatusService implements AgentBudgetStatusService
{
	private B2BCostCenterService<B2BCostCenterModel, B2BCustomerModel> b2bCostCenterService;
	private B2BBudgetService<B2BBudgetModel, B2BCustomerModel> b2bBudgetService;
	private UserService userService;

	@Override
	public List<AgentCostCenterBudgetData> getBudgetStatusForCurrentUser()
	{
		if (!(userService.getCurrentUser() instanceof B2BCustomerModel))
		{
			return Collections.emptyList();
		}
		final List<AgentCostCenterBudgetData> result = new ArrayList<>();
		// The cost centres the user can see: B2B search restrictions limit these to their unit's branch.
		for (final B2BCostCenterModel costCenter : b2bCostCenterService.getAllCostCenters())
		{
			if (Boolean.TRUE.equals(costCenter.getActive()))
			{
				result.add(statusOf(costCenter));
			}
		}
		result.sort(Comparator.comparing(AgentCostCenterBudgetData::getName, Comparator.nullsLast(String.CASE_INSENSITIVE_ORDER)));
		return result;
	}

	protected AgentCostCenterBudgetData statusOf(final B2BCostCenterModel costCenter)
	{
		final AgentCostCenterBudgetData data = new AgentCostCenterBudgetData();
		data.setCode(costCenter.getCode());
		data.setName(costCenter.getName());
		data.setCurrency(costCenter.getCurrency() == null ? null : costCenter.getCurrency().getIsocode());
		final Collection<B2BBudgetModel> current = b2bBudgetService.getCurrentBudgets(costCenter);
		final List<AgentBudgetData> budgets = new ArrayList<>();
		BigDecimal total = BigDecimal.ZERO;
		for (final B2BBudgetModel budget : current)
		{
			final AgentBudgetData b = new AgentBudgetData();
			b.setCode(budget.getCode());
			b.setName(budget.getName());
			b.setAmount(budget.getBudget());
			if (budget.getDateRange() != null)
			{
				b.setStartDate(budget.getDateRange().getStart());
				b.setEndDate(budget.getDateRange().getEnd());
			}
			budgets.add(b);
			if (budget.getBudget() != null)
			{
				total = total.add(budget.getBudget());
			}
		}
		data.setBudgets(budgets);
		if (current.isEmpty())
		{
			return data; // no current budget: nothing to compare against
		}
		// As the approval process does: the period of the first current budget.
		final StandardDateRange period = current.iterator().next().getDateRange();
		final Double cost = b2bCostCenterService.getTotalCost(costCenter, period.getStart(), period.getEnd());
		final BigDecimal spent = cost == null ? BigDecimal.ZERO : BigDecimal.valueOf(cost.doubleValue());
		data.setBudget(total);
		data.setSpent(spent);
		data.setRemaining(total.subtract(spent));
		data.setPeriodStart(period.getStart());
		data.setPeriodEnd(period.getEnd());
		return data;
	}

	public void setB2bCostCenterService(final B2BCostCenterService<B2BCostCenterModel, B2BCustomerModel> b2bCostCenterService)
	{
		this.b2bCostCenterService = b2bCostCenterService;
	}

	public void setB2bBudgetService(final B2BBudgetService<B2BBudgetModel, B2BCustomerModel> b2bBudgetService)
	{
		this.b2bBudgetService = b2bBudgetService;
	}

	public void setUserService(final UserService userService)
	{
		this.userService = userService;
	}
}
