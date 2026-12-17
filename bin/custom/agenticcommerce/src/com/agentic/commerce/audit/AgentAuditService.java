package com.agentic.commerce.audit;

import com.agentic.commerce.model.AgentActionAuditModel;


/**
 * Records agent actions (DESIGN.md sections 5 and 6.1): every write and commit tool call the agent makes, tied to its
 * conversation, so they can be reported on in Backoffice and so commit actions can be made idempotent.
 */
public interface AgentAuditService
{
	/**
	 * Stores one action. The conversation (AgentSession) is found by its id or created, for the current base site.
	 *
	 * @return the stored row, or the existing row when a row with the same non-empty idempotency key exists
	 */
	AgentActionAuditModel record(AgentActionRecord record);

	/** The row stored with this idempotency key, or null. */
	AgentActionAuditModel findByIdempotencyKey(String idempotencyKey);
}
